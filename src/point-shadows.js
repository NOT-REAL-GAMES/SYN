import { getRaw } from './io.js';

const shadowSize = 512;
const facesPerLight = 6;
const shadowNear = 0.5;
export const pointLightStride = 8;
export const shadowGuardTexels = 8;

export async function createPointShadows(device, modelLayout, lightBuffer, lightCount) {
    const shadowLightCount = Math.min(lightCount, Math.floor(device.limits.maxTextureArrayLayers / facesPerLight));
    const faceCount = shadowLightCount * facesPerLight;
    const format = 'depth24plus';
    const texture = device.createTexture({
        label: 'Point-light shadow maps',
        size: faceCount ? [shadowSize, shadowSize, faceCount] : [1, 1, 1],
        format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    const view = texture.createView({ dimension: '2d-array' });
    const sampler = device.createSampler({
        compare: 'less-equal',
        minFilter: 'linear',
        magFilter: 'linear',
    });
    if (!faceCount) return { view, sampler, render() {} };

    const lightLayout = device.createBindGroupLayout({
        entries: [{
            binding: 0,
            visibility: GPUShaderStage.VERTEX,
            buffer: { type: 'read-only-storage' },
        }],
    });
    const lightGroup = device.createBindGroup({
        layout: lightLayout,
        entries: [{ binding: 0, resource: { buffer: lightBuffer } }],
    });

    const passes = Array.from({ length: faceCount }, (_, layer) => ({
        colorAttachments: [],
        depthStencilAttachment: {
            view: texture.createView({ dimension: '2d', baseArrayLayer: layer, arrayLayerCount: 1 }),
            depthClearValue: 1,
            depthLoadOp: 'clear',
            depthStoreOp: 'store',
        },
    }));

    const module = device.createShaderModule({
        label: 'Point-light shadow vertex shader',
        code: await getRaw('./src/shaders/vertex/point-shadow.vert'),
    });
    const pipeline = await device.createRenderPipelineAsync({
        label: 'Point-light shadow pass',
        layout: device.createPipelineLayout({ bindGroupLayouts: [modelLayout, lightLayout] }),
        vertex: {
            module,
            entryPoint: 'main',
            // Leave texels past each cube edge for the lighting filter.
            constants: { faceScale: 1 - 2 * shadowGuardTexels / shadowSize },
            buffers: [{
                arrayStride: 12,
                attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
            }],
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format, depthWriteEnabled: true, depthCompare: 'less' },
    });

    function render(encoder, draws, lightData) {
        for (let lightIndex = 0; lightIndex < shadowLightCount; lightIndex++) {
            const radius = lightData?.[lightIndex * pointLightStride + pointLightStride - 1];
            if (radius <= shadowNear) continue;
            const firstLayer = lightIndex * facesPerLight;
            for (let layer = firstLayer; layer < firstLayer + facesPerLight; layer++) {
                const pass = encoder.beginRenderPass(passes[layer]);
                pass.setPipeline(pipeline);
                pass.setBindGroup(1, lightGroup);
                for (const { mesh, modelGroup } of draws) {
                    pass.setBindGroup(0, modelGroup);
                    pass.setVertexBuffer(0, mesh.vertexBuffer);
                    pass.setIndexBuffer(mesh.indexBuffer, mesh.indexFormat);
                    // The shader's instance index identifies the light and face being rendered.
                    pass.drawIndexed(mesh.indexCount, 1, 0, 0, layer);
                }
                pass.end();
            }
        }
    }

    return { view, sampler, render };
}
