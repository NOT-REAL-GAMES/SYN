import { getJSON } from './io.js';

export function meshKey({ modelSource, uvProjection }) {
    return uvProjection ? `${modelSource}\u0000${uvProjection}` : modelSource;
}

export async function loadSceneMeshes(device, objects) {
    const requests = new Map();
    for (const object of objects) {
        const renderable = object.components?.renderer;
        if (renderable?.modelSource) requests.set(meshKey(renderable), renderable);
    }

    const loaded = new Map();
    const models = await Promise.all(Array.from(requests, async ([key, { modelSource, uvProjection }]) => {
        if (!loaded.has(modelSource)) loaded.set(modelSource, getJSON(modelSource));
        const model = await loaded.get(modelSource);
        return [key, prepareMesh(model, modelSource, uvProjection)];
    }));

    return new Map(models.map(([key, mesh]) => [key, {
        vertexBuffer: uploadBuffer(device, mesh.positions, GPUBufferUsage.VERTEX),
        uvBuffer: uploadBuffer(device, mesh.uv, GPUBufferUsage.VERTEX),
        vertexNormalBuffer: uploadBuffer(device, mesh.normals, GPUBufferUsage.VERTEX),
        indexBuffer: uploadBuffer(device, mesh.indices, GPUBufferUsage.INDEX),
        indexFormat: mesh.indices instanceof Uint32Array ? 'uint32' : 'uint16',
        indexCount: mesh.indexCount,
    }]));
}

function prepareMesh(model, source, uvProjection) {
    const { positions, indices, uv: assetUV = [] } = model;
    const vertexCount = positions.length / 3;
    if (!Number.isInteger(vertexCount) || indices.length % 3 !== 0 ||
        indices.some(index => !Number.isInteger(index) || index < 0 || index >= vertexCount)) {
        throw new Error(`Invalid triangle mesh in ${source}`);
    }

    if (uvProjection && uvProjection !== 'yz') {
        throw new Error(`Unknown UV projection "${uvProjection}" in ${source}`);
    }
    const uv = uvProjection ? projectYZ(positions, vertexCount) : assetUV;
    // The cube and floor assets use UV pairs per corner. The sphere uses triplets per vertex.
    const uvPerCorner = !uvProjection && uv.length === indices.length * 2;
    const uvStride = !uvPerCorner && uv.length === vertexCount * 3 ? 3 : 2;
    if (uv.length && !uvPerCorner && uv.length !== vertexCount * uvStride) {
        throw new Error(`Invalid UVs in ${source}`);
    }

    const normals = generateNormals(positions, indices);
    const vertices = new Map();
    const packedPositions = [];
    const packedUVs = [];
    const packedNormals = [];
    const packedIndices = [];

    for (let corner = 0; corner < indices.length; ++corner) {
        const vertex = indices[corner];
        const uvOffset = (uvPerCorner ? corner : vertex) * uvStride;
        const u = uv[uvOffset] ?? 0;
        const v = uv[uvOffset + 1] ?? 0;
        const key = uvPerCorner ? `${vertex}/${u}/${v}` : vertex;
        let index = vertices.get(key);

        if (index === undefined) {
            index = vertices.size;
            vertices.set(key, index);
            const offset = vertex * 3;
            packedPositions.push(positions[offset], positions[offset + 1], positions[offset + 2]);
            packedNormals.push(normals[offset], normals[offset + 1], normals[offset + 2]);
            packedUVs.push(u, v);
        }

        packedIndices.push(index);
    }

    const useUint32 = vertices.size > 65536;
    // WebGPU's writeBuffer requires a byte count divisible by four.
    const indexData = useUint32
        ? new Uint32Array(packedIndices)
        : new Uint16Array(Math.ceil(packedIndices.length / 2) * 2);
    if (!useUint32) indexData.set(packedIndices);

    return {
        positions: new Float32Array(packedPositions),
        uv: new Float32Array(packedUVs),
        normals: new Float32Array(packedNormals),
        indices: indexData,
        indexCount: packedIndices.length,
    };
}

function projectYZ(positions, vertexCount) {
    let minY = Infinity;
    let maxY = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let offset = 0; offset < positions.length; offset += 3) {
        minY = Math.min(minY, positions[offset + 1]);
        maxY = Math.max(maxY, positions[offset + 1]);
        minZ = Math.min(minZ, positions[offset + 2]);
        maxZ = Math.max(maxZ, positions[offset + 2]);
    }

    const uv = new Float32Array(vertexCount * 2);
    for (let vertex = 0; vertex < vertexCount; ++vertex) {
        const y = positions[vertex * 3 + 1];
        const z = positions[vertex * 3 + 2];
        uv[vertex * 2] = minZ === maxZ ? 0.5 : (z - minZ) / (maxZ - minZ);
        uv[vertex * 2 + 1] = minY === maxY ? 0.5 : (maxY - y) / (maxY - minY);
    }
    return uv;
}

function generateNormals(positions, indices) {
    const normals = new Float32Array(positions.length);

    for (let triangle = 0; triangle < indices.length; triangle += 3) {
        const a = indices[triangle] * 3;
        const b = indices[triangle + 1] * 3;
        const c = indices[triangle + 2] * 3;
        const abX = positions[b] - positions[a];
        const abY = positions[b + 1] - positions[a + 1];
        const abZ = positions[b + 2] - positions[a + 2];
        const acX = positions[c] - positions[a];
        const acY = positions[c + 1] - positions[a + 1];
        const acZ = positions[c + 2] - positions[a + 2];

        // Cross AC with AB so clockwise faces produce outward normals.
        const x = acY * abZ - acZ * abY;
        const y = acZ * abX - acX * abZ;
        const z = acX * abY - acY * abX;

        for (let corner = triangle; corner < triangle + 3; ++corner) {
            const offset = indices[corner] * 3;
            normals[offset] += x;
            normals[offset + 1] += y;
            normals[offset + 2] += z;
        }
    }

    for (let offset = 0; offset < normals.length; offset += 3) {
        const length = Math.hypot(normals[offset], normals[offset + 1], normals[offset + 2]);
        if (length > 0) {
            normals[offset] /= length;
            normals[offset + 1] /= length;
            normals[offset + 2] /= length;
        }
    }

    return normals;
}

function uploadBuffer(device, data, usage) {
    const buffer = device.createBuffer({
        size: Math.max(4, data.byteLength),
        usage: usage | GPUBufferUsage.COPY_DST,
    });
    if (data.byteLength) device.queue.writeBuffer(buffer, 0, data);
    return buffer;
}
