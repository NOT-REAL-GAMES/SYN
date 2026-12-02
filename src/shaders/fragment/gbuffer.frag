struct Camera {
    viewProjection: mat4x4<f32>,
    position: vec4<f32>,
}

struct LightData {
    position: vec3<f32>,
    size: f32,
    color: vec3<f32>,
    radius: f32,
}

struct LightsBuffer {
    lights: array<LightData>,
}

@group(1) @binding(0) var materialSampler: sampler;
@group(1) @binding(1) var albedoTexture: texture_2d<f32>;
@group(1) @binding(2) var normalTexture: texture_2d<f32>;
@group(1) @binding(3) var heightTexture: texture_2d<f32>;
// Components: parallax UV scale, normal strength, height inversion, normal Y sign.
@group(1) @binding(4) var<uniform> materialProperties: vec4<f32>;
@group(2) @binding(0) var<uniform> camera: Camera;
@group(2) @binding(1) var<storage, read> lightsBuffer: LightsBuffer;

struct GBufferOutput {
    @location(0) normals: vec4<f32>,
    @location(1) albedo: vec4<f32>,
    @location(2) reliefVisibility: vec4<f32>,
}

struct UvFootprint {
    dx: vec2<f32>,
    dy: vec2<f32>,
}

struct ParallaxHit {
    uv: vec2<f32>,
    depth: f32,
}

const reliefLightCount = 3u;

fn surface_depth(uv: vec2<f32>, footprint: UvFootprint) -> f32 {
    let height = textureSampleGrad(heightTexture, materialSampler, uv, footprint.dx, footprint.dy).r;
    return select(1.0 - height, height, materialProperties.z >= 0.5);
}

fn parallax_hit(uv: vec2<f32>, view: vec3<f32>, scale: f32, footprint: UvFootprint) -> ParallaxHit {
    let ray = -scale * view.xy / max(view.z, 0.05);
    let layers = u32(mix(32.0, 12.0, clamp(view.z, 0.0, 1.0)));
    let layerDepth = 1.0 / f32(layers);
    var previousGap = -surface_depth(uv, footprint);
    if (previousGap >= 0.0) {
        return ParallaxHit(uv, 0.0);
    }

    for (var i = 1u; i <= layers; i++) {
        let depth = f32(i) * layerDepth;
        let rayUv = uv + ray * depth;
        let gap = depth - surface_depth(rayUv, footprint);
        if (gap >= 0.0) {
            // Interpolate the crossing between the last sample above the surface and this one.
            let crossing = depth - layerDepth * gap / (gap - previousGap);
            return ParallaxHit(uv + ray * crossing, crossing);
        }
        previousGap = gap;
    }
    return ParallaxHit(uv + ray, 1.0);
}

fn relief_visibility(hit: ParallaxHit, light: vec3<f32>, scale: f32, footprint: UvFootprint) -> f32 {
    if (light.z <= 0.001) {
        return 0.0;
    }
    if (hit.depth <= 0.015) {
        return 1.0;
    }

    let ray = scale * light.xy / max(light.z, 0.05);
    let layers = u32(mix(20.0, 8.0, clamp(light.z, 0.0, 1.0)));
    var occlusion = 0.0;
    for (var i = 1u; i < layers; i++) {
        let climb = hit.depth * f32(i) / f32(layers);
        let gap = hit.depth - climb - surface_depth(hit.uv + ray * climb, footprint);
        // Ignore small differences from intersection refinement and texture filtering.
        occlusion = max(occlusion, smoothstep(0.023, 0.075, gap));
        if (occlusion >= 0.999) {
            break;
        }
    }
    return 1.0 - occlusion;
}

fn encode_normal(normal: vec3<f32>) -> vec2<f32> {
    let diamond = normal.xy / (abs(normal.x) + abs(normal.y) + abs(normal.z));
    if (normal.z >= 0.0) {
        return diamond;
    }
    return (1.0 - abs(diamond.yx)) * select(vec2(-1.0), vec2(1.0), diamond >= vec2(0.0));
}

@fragment
fn main(
    @location(0) uv: vec2<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) worldPosition: vec3<f32>,
) -> GBufferOutput {
    // Capture the footprint before texture-dependent branches so every march sample can use a stable mip.
    let footprint = UvFootprint(dpdx(uv), dpdy(uv));
    let worldDx = dpdx(worldPosition);
    let worldDy = dpdy(worldPosition);
    let geometricNormal = normalize(normal);
    var shadingNormal = geometricNormal;
    var surfaceUv = uv;
    var visibility = vec3(1.0);

    let determinant = footprint.dx.x * footprint.dy.y - footprint.dx.y * footprint.dy.x;
    if ((materialProperties.x > 0.0 || materialProperties.y > 0.0) && abs(determinant) > 1e-10) {
        let orientation = sign(determinant);
        let tangent = (worldDx * footprint.dy.y - worldDy * footprint.dx.y) * orientation;
        let bitangent = (worldDy * footprint.dx.x - worldDx * footprint.dy.x) * orientation;
        let orthogonalTangent = tangent - geometricNormal * dot(tangent, geometricNormal);
        if (dot(orthogonalTangent, orthogonalTangent) > 1e-16) {
            let tangentX = normalize(orthogonalTangent);
            let tangentY = cross(geometricNormal, tangentX);
            let handedness = select(-1.0, 1.0, dot(tangentY, bitangent) >= 0.0);
            let tangentToWorld = mat3x3(tangentX, tangentY * handedness, geometricNormal);
            let worldToTangent = transpose(tangentToWorld);

            let view = worldToTangent * normalize(camera.position.xyz - worldPosition);
            let scale = materialProperties.x * smoothstep(0.03, 0.18, view.z);
            if (scale > 0.0001) {
                let hit = parallax_hit(uv, view, scale, footprint);
                surfaceUv = hit.uv;
                let lightCount = min(reliefLightCount, arrayLength(&lightsBuffer.lights));
                for (var i = 0u; i < lightCount; i++) {
                    let light = lightsBuffer.lights[i];
                    let toLight = light.position - worldPosition;
                    let squaredDistance = dot(toLight, toLight);
                    if (squaredDistance > 0.000001 && squaredDistance < light.radius * light.radius) {
                        visibility[i] = relief_visibility(hit, worldToTangent * normalize(toLight), scale, footprint);
                    }
                }
            }

            if (materialProperties.y > 0.0) {
                let mapped = textureSampleGrad(normalTexture, materialSampler, surfaceUv, footprint.dx, footprint.dy).rgb * 2.0 - 1.0;
                let normalXy = vec2(mapped.x, mapped.y * materialProperties.w) * materialProperties.y;
                shadingNormal = normalize(tangentToWorld * vec3(normalXy, max(mapped.z, 0.001)));
            }
        }
    }

    var out: GBufferOutput;
    out.normals = vec4(encode_normal(shadingNormal), encode_normal(geometricNormal));
    out.albedo = textureSampleGrad(albedoTexture, materialSampler, surfaceUv, footprint.dx, footprint.dy);
    out.reliefVisibility = vec4(visibility, 1.0);
    return out;
}
