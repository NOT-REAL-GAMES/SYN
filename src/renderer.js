import { update } from './base.js';
import { getJSON, getRaw } from './io.js';
import { glm, mat4, quat } from './math.js';
import { loadSceneMeshes, meshKey } from './meshes.js';
import { createPointShadows, pointLightStride, shadowGuardTexels } from './point-shadows.js';
import { mainScene } from './scenes.js';
import { createSolidColorTexture } from './utils.js';

export let device;
export let canvas;
export let context;
export let contextTexture;
export let depthTexture;

const resolutionScale = 1;
const matrixSize = 16 * Float32Array.BYTES_PER_ELEMENT;
const modelSize = 2 * matrixSize;
const vectorSize = 4 * Float32Array.BYTES_PER_ELEMENT;
const defaultLightRadius = 100;
const origin = [0, 0, 0];
const unitScale = [1, 1, 1];
const identityTransform = { position: origin, rotation: origin, scale: unitScale };
const unvisited = 0;
const pending = 1;
const resolved = 2;

let state;
let initialization;
let frameId;

function createDataBuffer(label, size, usage = GPUBufferUsage.UNIFORM) {
    return device.createBuffer({ label, size, usage: usage | GPUBufferUsage.COPY_DST });
}

function createGroup(label, layout, resources) {
    return device.createBindGroup({
        label,
        layout,
        entries: resources.map((resource, binding) => ({ binding, resource })),
    });
}

function createLayout(label, visibility, bindings) {
    return device.createBindGroupLayout({
        label,
        entries: bindings.map((entry, binding) => ({ binding, visibility, ...entry })),
    });
}

async function loadPipeline(name) {
    const config = await getJSON(`./src/pipelines/${name}.pipeline`);
    const shader = await getJSON(config.shader);
    const [vertex, fragment] = await Promise.all([getRaw(shader.vertex), getRaw(shader.fragment)]);
    return {
        config,
        vertex: {
            module: device.createShaderModule({ label: shader.vertex, code: vertex }),
            entryPoint: 'main',
            buffers: shader.vertexBuffers,
        },
        fragment: {
            module: device.createShaderModule({ label: shader.fragment, code: fragment }),
            entryPoint: 'main',
        },
    };
}

function createPipeline({ config, vertex, fragment }, layouts, targets = config.targets, fragmentConstants) {
    return device.createRenderPipelineAsync({
        label: config.name,
        layout: device.createPipelineLayout({ bindGroupLayouts: layouts }),
        vertex,
        fragment: { ...fragment, targets, constants: fragmentConstants },
        primitive: { frontFace: 'cw', cullMode: config.cullMode, topology: 'triangle-list' },
        depthStencil: config.depthStencil,
    });
}

function materialName(object) {
    const name = object.components?.renderer?.materials?.[0];
    return typeof name === 'string' && name ? name : null;
}

async function loadTextureView(source, format) {
    const response = await fetch(source);
    if (!response.ok) throw new Error(`Could not load texture ${source} (${response.status})`);

    const decodeOptions = { colorSpaceConversion: 'none', premultiplyAlpha: 'none' };
    const image = await createImageBitmap(await response.blob(), decodeOptions);
    let texture;
    try {
        const mipLevelCount = Math.floor(Math.log2(Math.max(image.width, image.height))) + 1;
        texture = device.createTexture({
            label: source,
            size: [image.width, image.height],
            mipLevelCount,
            format,
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
        });
        for (let mipLevel = 0; mipLevel < mipLevelCount; mipLevel++) {
            const width = Math.max(1, image.width >> mipLevel);
            const height = Math.max(1, image.height >> mipLevel);
            const mip = mipLevel === 0 ? image : await createImageBitmap(image, {
                ...decodeOptions,
                resizeWidth: width,
                resizeHeight: height,
                resizeQuality: 'high',
            });
            try {
                device.queue.copyExternalImageToTexture({ source: mip }, { texture, mipLevel }, [width, height]);
            } finally {
                if (mip !== image) mip.close();
            }
        }
        return texture.createView();
    } catch (error) {
        texture?.destroy();
        throw error;
    } finally {
        image.close();
    }
}

async function loadMaterials(objects, layout) {
    const sampler = device.createSampler({
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
    });
    const [flatNormal, flatHeight] = await Promise.all([
        createSolidColorTexture(128 / 255, 128 / 255, 1, 1),
        createSolidColorTexture(1, 1, 1, 1),
    ]);
    const flatNormalView = flatNormal.createView();
    const flatHeightView = flatHeight.createView();
    const textures = new Map();
    function textureView(source, format) {
        const key = `${format}:${source}`;
        if (!textures.has(key)) textures.set(key, loadTextureView(source, format));
        return textures.get(key);
    }

    const names = new Set(objects.map(materialName));
    names.add(null);
    const materials = await Promise.all(Array.from(names, async name => {
        const material = name ? await getJSON(`./src/materials/${name}.material`) : null;
        const slots = material?.buffers ?? [];
        const albedo = slots.find(slot => slot.name === 'albedo');
        const normalSource = slots.find(slot => slot.name === 'normal')?.textureSrc;
        const heightSource = slots.find(slot => slot.name === 'height')?.textureSrc;
        const [albedoView, normalView, heightView] = await Promise.all([
            albedo?.textureSrc ? textureView(albedo.textureSrc, 'rgba8unorm-srgb') :
                createSolidColorTexture(...(albedo?.color ?? [0.6, 0.6, 0.6, 1])).then(texture => texture.createView()),
            normalSource ? textureView(normalSource, 'rgba8unorm') : flatNormalView,
            heightSource ? textureView(heightSource, 'rgba8unorm') : flatHeightView,
        ]);

        const parameters = new Float32Array([
            heightSource ? Math.max(0, material.parallaxScale ?? 0.05) : 0,
            normalSource ? Math.max(0, material.normalStrength ?? 1) : 0,
            material?.invertHeight ? 1 : 0,
            material?.normalYSign < 0 ? -1 : 1,
        ]);
        const label = name ?? 'Default material';
        const buffer = createDataBuffer(`${label} parameters`, vectorSize);
        device.queue.writeBuffer(buffer, 0, parameters);
        return [name, createGroup(label, layout, [sampler, albedoView, normalView, heightView, { buffer }])];
    }));
    return new Map(materials);
}

function prepareTransforms(scene) {
    const nodes = new Map();
    const transforms = [];
    const pointLights = [];
    for (const [name, object] of Object.entries(scene)) {
        const node = { object, parent: undefined, world: null, visit: unvisited };
        nodes.set(name, node);
        transforms.push(node);
        if (object.components?.light?.type === 'point') pointLights.push(node);
    }
    return { nodes, transforms, pointLights, transformStack: new Array(transforms.length) };
}

function prepareDraws(transforms, meshes, materials, modelLayout) {
    const draws = [];
    for (const node of transforms) {
        const renderable = node.object.components?.renderer;
        if (renderable) {
            draws.push({
                node,
                mesh: meshes.get(meshKey(renderable)),
                materialGroup: materials.get(materialName(node.object)),
            });
        } else {
            node.world = new Float32Array(16);
        }
    }

    const alignment = device.limits.minUniformBufferOffsetAlignment;
    const stride = Math.ceil(modelSize / alignment) * alignment;
    const modelData = new Float32Array(Math.max(1, draws.length) * stride / Float32Array.BYTES_PER_ELEMENT);
    const modelBuffer = createDataBuffer('Model and normal matrices', modelData.byteLength);
    for (const [index, draw] of draws.entries()) {
        const offset = index * stride;
        draw.node.world = new Float32Array(modelData.buffer, offset, 16);
        draw.node.normal = new Float32Array(modelData.buffer, offset + matrixSize, 16);
        draw.modelGroup = createGroup('Model transform', modelLayout, [
            { buffer: modelBuffer, offset, size: modelSize },
        ]);
    }

    return { draws, modelData, modelBuffer };
}

async function initialize() {
    if (!navigator.gpu) throw new Error('SYN needs a browser with WebGPU enabled.');
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) throw new Error('WebGPU could not find a graphics adapter.');
    device = await adapter.requestDevice();

    canvas = document.querySelector('#syn');
    context = canvas.getContext('webgpu');
    const format = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format, usage: GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT });

    const modelLayout = createLayout('Model', GPUShaderStage.VERTEX, [{ buffer: { minBindingSize: modelSize } }]);
    const materialLayout = createLayout('Material', GPUShaderStage.FRAGMENT, [
        { sampler: {} },
        { texture: {} },
        { texture: {} },
        { texture: {} },
        { buffer: { minBindingSize: vectorSize } },
    ]);
    const cameraLayout = createLayout('Geometry camera and lights', GPUShaderStage.FRAGMENT, [
        { buffer: { minBindingSize: matrixSize + vectorSize }, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT },
        { buffer: { type: 'read-only-storage' } },
    ]);
    const lightingCameraLayout = createLayout('Lighting camera', GPUShaderStage.FRAGMENT, [
        { buffer: {} },
        { buffer: {} },
    ]);
    const gBufferLayout = createLayout('G-buffer textures', GPUShaderStage.FRAGMENT, [
        { texture: { sampleType: 'unfilterable-float' } },
        { texture: { sampleType: 'float' } },
        { texture: { sampleType: 'depth' } },
        { texture: { sampleType: 'float' } },
    ]);
    const lightLayout = createLayout('Point lights and shadow maps', GPUShaderStage.FRAGMENT, [
        { buffer: { type: 'read-only-storage' } },
        { texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { sampler: { type: 'comparison' } },
    ]);

    const scene = mainScene.gameObjects;
    const objects = Object.values(scene);
    const graph = prepareTransforms(scene);
    const lightCount = graph.pointLights.length;
    const lightData = new Float32Array(Math.max(1, lightCount) * pointLightStride);
    const lightBuffer = createDataBuffer('Point lights', lightData.byteLength, GPUBufferUsage.STORAGE);
    const [meshes, materials, gBufferSource, deferredSource, shadows] = await Promise.all([
        loadSceneMeshes(device, objects),
        loadMaterials(objects, materialLayout),
        loadPipeline('gbuffer'),
        loadPipeline('deferred'),
        createPointShadows(device, modelLayout, lightBuffer, lightCount),
    ]);

    const [gBufferPipeline, deferredPipeline] = await Promise.all([
        createPipeline(gBufferSource, [modelLayout, materialLayout, cameraLayout]),
        createPipeline(deferredSource, [lightingCameraLayout, gBufferLayout, lightLayout], [{ format }], { shadowGuardTexels }),
    ]);

    const cameraData = new Float32Array(20);
    const cameraBuffer = createDataBuffer('View projection and eye position', cameraData.byteLength);
    const inverseCameraBuffer = createDataBuffer('Inverse view projection', matrixSize);
    const outputSize = new Float32Array(2);
    const outputSizeBuffer = createDataBuffer('Canvas size', outputSize.byteLength);
    const gBufferPass = {
        colorAttachments: [
            { clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' },
            { clearValue: [0, 0, 0, 1], loadOp: 'clear', storeOp: 'store' },
            { clearValue: [1, 1, 1, 1], loadOp: 'clear', storeOp: 'store' },
        ],
        depthStencilAttachment: { depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'store' },
    };
    const deferredPass = {
        colorAttachments: [{ clearValue: [1, 0.7, 0.8, 1], loadOp: 'clear', storeOp: 'store' }],
    };

    state = {
        ...graph,
        ...prepareDraws(graph.transforms, meshes, materials, modelLayout),
        camera: graph.nodes.get('camera'),
        cameraBuffer,
        cameraData,
        inverseCameraBuffer,
        viewProjection: cameraData.subarray(0, 16),
        inverseViewProjection: new Float32Array(16),
        rotation: new Float32Array(4),
        localTransform: new Float32Array(16),
        outputSize,
        outputSizeBuffer,
        lightData,
        lightBuffer,
        cameraGroup: createGroup('Geometry camera and lights', cameraLayout, [
            { buffer: cameraBuffer },
            { buffer: lightBuffer },
        ]),
        lightingCameraGroup: createGroup('Lighting camera', lightingCameraLayout, [
            { buffer: inverseCameraBuffer },
            { buffer: outputSizeBuffer },
        ]),
        lightGroup: createGroup('Point lights and shadow maps', lightLayout, [
            { buffer: lightBuffer },
            shadows.view,
            shadows.sampler,
        ]),
        gBufferLayout,
        gBufferFormats: [
            ...gBufferSource.config.targets.map(target => target.format),
            gBufferSource.config.depthStencil.format,
        ],
        gBufferTextures: [],
        gBufferPipeline,
        deferredPipeline,
        gBufferPass,
        deferredPass,
        shadows,
        submission: [null],
    };

    device.lost.then(info => {
        cancelAnimationFrame(frameId);
        state = undefined;
        if (info.reason !== 'destroyed') console.error(`WebGPU device lost: ${info.message}`);
    });
    frameId = requestAnimationFrame(frame);
}

export function init() {
    initialization ??= initialize();
    return initialization;
}

function resizeIfNeeded(current) {
    const maxSize = device.limits.maxTextureDimension2D;
    const width = Math.max(1, Math.min(maxSize, canvas.clientWidth));
    const height = Math.max(1, Math.min(maxSize, canvas.clientHeight));
    if (current.outputSize[0] === width && current.outputSize[1] === height) return;

    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    current.outputSize[0] = width;
    current.outputSize[1] = height;
    device.queue.writeBuffer(current.outputSizeBuffer, 0, current.outputSize);

    const size = [Math.max(1, Math.floor(width / resolutionScale)),
        Math.max(1, Math.floor(height / resolutionScale))];
    const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
    for (const texture of current.gBufferTextures) texture.destroy();
    current.gBufferTextures = current.gBufferFormats.map(format =>
        device.createTexture({ label: `G-buffer ${format}`, size, usage, format }));
    depthTexture = current.gBufferTextures[current.gBufferTextures.length - 1];

    const [normal, albedo, relief, depth] = current.gBufferTextures.map(texture => texture.createView());
    current.gBufferGroup = createGroup('G-buffer textures', current.gBufferLayout, [normal, albedo, depth, relief]);
    current.gBufferPass.colorAttachments[0].view = normal;
    current.gBufferPass.colorAttachments[1].view = albedo;
    current.gBufferPass.colorAttachments[2].view = relief;
    current.gBufferPass.depthStencilAttachment.view = depth;
}

function updateTransform(node, parent, current) {
    const { position = origin, rotation = origin, scale = unitScale } = node.object.transform ?? identityTransform;
    const { world, normal } = node;
    quat.fromEuler(rotation[0], rotation[1], rotation[2], parent ? 'xyz' : undefined, current.rotation);
    const local = parent ? current.localTransform : world;
    mat4.fromRotationTranslationScale(current.rotation, position, scale, local);
    if (parent) mat4.multiply(parent.world, local, world);
    if (normal) {
        if (mat4.invert(world, normal)) mat4.transpose(normal, normal);
        else mat4.identity(normal);
    }
    node.parent = parent;
    node.visit = resolved;
}

function updateTransforms(current) {
    const { nodes, transforms, transformStack } = current;
    for (const node of transforms) node.visit = unvisited;

    for (const node of transforms) {
        let length = 0;
        let cursor = node;
        while (cursor?.visit === unvisited) {
            cursor.visit = pending;
            transformStack[length++] = cursor;
            cursor = nodes.get(cursor.object.transform?.parent);
        }

        // A missing parent or an edge back into this chain makes its last node a local root.
        let parent = cursor?.visit === resolved ? cursor : undefined;
        while (length > 0) {
            const child = transformStack[--length];
            updateTransform(child, parent, current);
            parent = child;
        }
    }
    device.queue.writeBuffer(current.modelBuffer, 0, current.modelData);
}

function updateCamera(current) {
    const camera = current.camera?.object;
    const { position = origin, rotation = origin } = camera?.transform ?? identityTransform;
    const projection = current.viewProjection;
    const fov = camera?.components?.camera?.fov ?? 45;
    mat4.perspective(glm.toRadian(fov),
        current.outputSize[0] / current.outputSize[1], 0.1, 1000000, projection);
    mat4.rotateX(projection, glm.toRadian(rotation[0]), projection);
    mat4.rotateY(projection, glm.toRadian(rotation[1]), projection);
    mat4.rotateZ(projection, glm.toRadian(rotation[2]), projection);
    mat4.translate(projection, position, projection);
    const parent = current.camera?.parent;
    if (parent && mat4.invert(parent.world, current.localTransform)) {
        mat4.multiply(projection, current.localTransform, projection);
    }
    const inverse = mat4.invert(projection, current.inverseViewProjection);
    // The inverse projection maps clip-space (0, 0, 1, 0) back to the eye.
    current.cameraData[16] = inverse[8] / inverse[11];
    current.cameraData[17] = inverse[9] / inverse[11];
    current.cameraData[18] = inverse[10] / inverse[11];
    current.cameraData[19] = 1;
    device.queue.writeBuffer(current.cameraBuffer, 0, current.cameraData);
    device.queue.writeBuffer(current.inverseCameraBuffer, 0, inverse);
}

function updateLights(current) {
    const { pointLights, lightData } = current;
    for (let i = 0; i < pointLights.length; i++) {
        const { object, world } = pointLights[i];
        const light = object.components?.light;
        const offset = i * pointLightStride;
        const validPosition = Number.isFinite(world[12]) && Number.isFinite(world[13]) && Number.isFinite(world[14]);
        lightData[offset] = validPosition ? world[12] : 0;
        lightData[offset + 1] = validPosition ? world[13] : 0;
        lightData[offset + 2] = validPosition ? world[14] : 0;
        const size = light?.size;
        const emitterRadius = Number.isFinite(size) ? Math.fround(size) : 0;
        lightData[offset + 3] = Number.isFinite(emitterRadius) && emitterRadius > 0 ? emitterRadius : 0;
        for (let channel = 0; channel < 3; channel++) {
            const value = light?.color?.[channel] ?? 1;
            const color = Number.isFinite(value) ? Math.fround(value) : 0;
            lightData[offset + 4 + channel] = Number.isFinite(color) ? color : 0;
        }

        const value = light?.radius ?? defaultLightRadius;
        const radius = Number.isFinite(value) ? Math.fround(value) : 0;
        const active = light?.type === 'point' && light.enabled !== false && validPosition && radius > 0 && Number.isFinite(radius);
        lightData[offset + 7] = active ? radius : 0;
    }
    device.queue.writeBuffer(current.lightBuffer, 0, lightData);
}

export function render(time = Date.now()) {
    const current = state;
    if (!current) return;

    resizeIfNeeded(current);
    update(time);
    updateTransforms(current);
    updateCamera(current);
    updateLights(current);

    const encoder = device.createCommandEncoder({ label: 'SYN frame' });
    current.shadows.render(encoder, current.draws, current.lightData);

    const geometry = encoder.beginRenderPass(current.gBufferPass);
    geometry.setPipeline(current.gBufferPipeline);
    geometry.setBindGroup(2, current.cameraGroup);
    for (const { mesh, modelGroup, materialGroup } of current.draws) {
        geometry.setBindGroup(0, modelGroup);
        geometry.setBindGroup(1, materialGroup);
        geometry.setVertexBuffer(0, mesh.vertexBuffer);
        geometry.setVertexBuffer(1, mesh.uvBuffer);
        geometry.setVertexBuffer(2, mesh.vertexNormalBuffer);
        geometry.setIndexBuffer(mesh.indexBuffer, mesh.indexFormat);
        geometry.drawIndexed(mesh.indexCount);
    }
    geometry.end();

    contextTexture = context.getCurrentTexture();
    current.deferredPass.colorAttachments[0].view = contextTexture.createView();
    const lighting = encoder.beginRenderPass(current.deferredPass);
    lighting.setPipeline(current.deferredPipeline);
    lighting.setBindGroup(0, current.lightingCameraGroup);
    lighting.setBindGroup(1, current.gBufferGroup);
    lighting.setBindGroup(2, current.lightGroup);
    lighting.draw(6);
    lighting.end();

    current.submission[0] = encoder.finish();
    device.queue.submit(current.submission);
}

function frame() {
    render();
    if (state) frameId = requestAnimationFrame(frame);
}
