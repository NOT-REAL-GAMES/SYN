@group(1) @binding(0) var gBufferNormal: texture_2d<f32>;
@group(1) @binding(1) var gBufferAlbedo: texture_2d<f32>;
@group(1) @binding(2) var gBufferDepth: texture_depth_2d;
@group(1) @binding(3) var gBufferReliefVisibility: texture_2d<f32>;

struct LightData {
    position: vec4<f32>,
    color: vec3<f32>,
    radius: f32,
}

struct LightsBuffer {
    lights: array<LightData>,
}

@group(2) @binding(0) var<storage, read> lightsBuffer: LightsBuffer;
@group(2) @binding(1) var shadowMaps: texture_depth_2d_array;
@group(2) @binding(2) var shadowSampler: sampler_comparison;

@group(0) @binding(0) var<uniform> inverseViewProjection: mat4x4<f32>;
@group(0) @binding(1) var<uniform> outputSize: vec2<f32>;

const reliefLightCount = 3u;

fn decode_normal(encoded: vec2<f32>) -> vec3<f32> {
    var normal = vec3(encoded, 1.0 - abs(encoded.x) - abs(encoded.y));
    let correction = max(-normal.z, 0.0);
    normal.x -= select(-correction, correction, normal.x >= 0.0);
    normal.y -= select(-correction, correction, normal.y >= 0.0);
    return normalize(normal);
}

fn world_from_screen_coord(coord: vec2<f32>, depth: f32) -> vec3<f32> {
    let clipPosition = vec4(coord.x * 2.0 - 1.0, 1.0 - coord.y * 2.0, depth, 1.0);
    let position = inverseViewProjection * clipPosition;
    return position.xyz / position.w;
}

fn tone_map(color: vec3<f32>) -> vec3<f32> {
    let peak = max(max(color.r, color.g), color.b);
    let knee = 0.8;
    if (peak <= knee) {
        return color;
    }

    // Roll off bright values for the canvas while preserving the ratio between color channels.
    let shoulder = 1.0 - knee;
    let mappedPeak = 1.0 - shoulder * shoulder / (shoulder + peak - knee);
    return color * (mappedPeak / peak);
}

fn shadow_visibility(lightIndex: u32, direction: vec3<f32>, radius: f32, incidence: f32) -> f32 {
    let magnitude = abs(direction);
    var face: i32;
    var projected: vec3<f32>;

    // Select the face by its dominant axis. The signs match the projection in point-shadow.vert.
    if (magnitude.x >= max(magnitude.y, magnitude.z)) {
        let positive = direction.x >= 0.0;
        face = select(1, 0, positive);
        projected = vec3(select(direction.z, -direction.z, positive), direction.y, magnitude.x);
    } else if (magnitude.y >= magnitude.z) {
        let positive = direction.y >= 0.0;
        face = select(3, 2, positive);
        projected = vec3(direction.x, select(direction.z, -direction.z, positive), magnitude.y);
    } else {
        let positive = direction.z >= 0.0;
        face = select(5, 4, positive);
        projected = vec3(select(-direction.x, direction.x, positive), direction.y, magnitude.z);
    }

    let near = 0.5;
    if (projected.z <= near) {
        return 1.0;
    }
    let texel = 1.0 / f32(textureDimensions(shadowMaps).x);
    // The shadow pass leaves a two-texel guard band so the taps stay on this face at cube edges.
    let faceScale = 1.0 - 4.0 * texel;
    let ndc = projected.xy * (faceScale / projected.z);
    let uv = vec2(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);

    // The wider kernel needs more slope bias to avoid neighboring taps self-shadowing a grazing surface.
    let worldTexel = 2.0 * projected.z * texel / faceScale;
    let slope = sqrt(max(0.0, 1.0 - incidence * incidence)) / max(0.25, incidence);
    let receiverDistance = max(near, projected.z - (0.032 + worldTexel * min(4.0, slope) * 1.8));
    let depth = (receiverDistance - near) * radius / ((radius - near) * receiverDistance);

    let layer = i32(lightIndex) * 6 + face;
    let offset = 0.85 * texel;
    // Four bilinear comparison taps smooth the edge with a fixed sampling cost.
    let topLeft = textureSampleCompareLevel(shadowMaps, shadowSampler, uv + vec2(-offset, -offset), layer, depth);
    let topRight = textureSampleCompareLevel(shadowMaps, shadowSampler, uv + vec2(offset, -offset), layer, depth);
    let bottomLeft = textureSampleCompareLevel(shadowMaps, shadowSampler, uv + vec2(-offset, offset), layer, depth);
    let bottomRight = textureSampleCompareLevel(shadowMaps, shadowSampler, uv + vec2(offset, offset), layer, depth);
    return 0.25 * (topLeft + topRight + bottomLeft + bottomRight);
}

@fragment
fn main(@builtin(position) coord: vec4<f32>) -> @location(0) vec4<f32> {
    let size = textureDimensions(gBufferDepth);
    let pixel = min(vec2<u32>(coord.xy * vec2<f32>(size) / outputSize), size - vec2(1u));
    let samplePixel = vec2<i32>(pixel);
    let depth = textureLoad(gBufferDepth, samplePixel, 0);
    if (depth >= 1.0) {
        discard;
    }

    // Reconstruct from the same texel center used by the geometry pass.
    let position = world_from_screen_coord((vec2<f32>(pixel) + 0.5) / vec2<f32>(size), depth);
    let normals = textureLoad(gBufferNormal, samplePixel, 0);
    let normal = decode_normal(normals.xy);
    let geometricNormal = decode_normal(normals.zw);
    let albedo = textureLoad(gBufferAlbedo, samplePixel, 0).rgb;
    let reliefVisibility = textureLoad(gBufferReliefVisibility, samplePixel, 0).rgb;
    let shadowLightCount = textureNumLayers(shadowMaps) / 6u;
    var result = vec3(0.2, 0.075, 0.15);

    for (var i = 0u; i < arrayLength(&lightsBuffer.lights); i++) {
        let light = lightsBuffer.lights[i];
        let toLight = light.position.xyz - position;
        let distance = length(toLight);
        if (distance <= 0.0001 || distance >= light.radius) {
            continue;
        }
        let lightDirection = toLight / distance;
        let diffuse = clamp(dot(normal, lightDirection), 0.0, 1.0);
        let geometricIncidence = clamp(dot(geometricNormal, lightDirection), 0.0, 1.0);
        if (diffuse <= 0.0 || geometricIncidence <= 0.0) {
            continue;
        }

        let falloff = 1.0 - distance / light.radius;
        var visibility = 1.0;
        if (i < shadowLightCount) {
            visibility = shadow_visibility(i, -toLight, light.radius, geometricIncidence);
        }
        if (i < reliefLightCount) {
            visibility *= reliefVisibility[i];
        }
        result += albedo * light.color * (diffuse * falloff * falloff * visibility);
    }

    return vec4(tone_map(result), 1.0);
}
