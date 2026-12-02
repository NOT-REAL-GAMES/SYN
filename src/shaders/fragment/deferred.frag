@group(1) @binding(0) var gBufferNormal: texture_2d<f32>;
@group(1) @binding(1) var gBufferAlbedo: texture_2d<f32>;
@group(1) @binding(2) var gBufferDepth: texture_depth_2d;
@group(1) @binding(3) var gBufferReliefVisibility: texture_2d<f32>;

struct LightData {
    position: vec3<f32>,
    size: f32,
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
const pointFilterRadius = 0.85;
override shadowGuardTexels: f32;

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

fn mean_blocker_gap(texelPosition: vec2<f32>, layer: i32, depth: f32, bias: f32,
                    planeSlope: vec2<f32>, searchRadius: f32) -> f32 {
    let taps = array(vec2(0.0, 0.0), vec2(-0.866, 0.5), vec2(0.866, 0.5), vec2(0.0, -1.0));
    var sum = 0.0;
    var count = 0.0;
    for (var i = 0u; i < 4u; i++) {
        let pixel = vec2<i32>(floor(texelPosition + taps[i] * searchRadius));
        let fromReceiver = vec2<f32>(pixel) + 0.5 - texelPosition;
        let gap = depth + dot(planeSlope, fromReceiver) - textureLoad(shadowMaps, pixel, layer, 0);
        if (gap > bias) {
            sum += gap;
            count += 1.0;
        }
    }
    return sum / max(1.0, count);
}

fn filter_shadow(texelPosition: vec2<f32>, texel: f32, layer: i32, depth: f32,
                 planeSlope: vec2<f32>, filterRadius: f32) -> f32 {
    // At larger radii, spread the taps' horizontal and vertical positions along the edge.
    let r = filterRadius;
    let t = r * mix(1.0, 0.35, smoothstep(pointFilterRadius, 2.0, r));
    let taps = array(vec2(-r, -t), vec2(t, -r), vec2(r, t), vec2(-t, r));
    var visibility = 0.0;
    for (var i = 0u; i < 4u; i++) {
        let tap = taps[i];
        visibility += textureSampleCompareLevel(shadowMaps, shadowSampler,
            (texelPosition + tap) * texel, layer, depth + dot(planeSlope, tap));
    }
    return visibility * 0.25;
}

fn shadow_visibility(lightIndex: u32, direction: vec3<f32>, radius: f32, emitterSize: f32,
                     geometricNormal: vec3<f32>, incidence: f32) -> f32 {
    let magnitude = abs(direction);
    var face: i32;
    var projected: vec3<f32>;
    var faceNormal: vec2<f32>;

    // Select the face by its dominant axis. The signs match the projection in point-shadow.vert.
    if (magnitude.x >= max(magnitude.y, magnitude.z)) {
        let positive = direction.x >= 0.0;
        face = select(1, 0, positive);
        projected = vec3(select(direction.z, -direction.z, positive), direction.y, magnitude.x);
        faceNormal = vec2(select(geometricNormal.z, -geometricNormal.z, positive), geometricNormal.y);
    } else if (magnitude.y >= magnitude.z) {
        let positive = direction.y >= 0.0;
        face = select(3, 2, positive);
        projected = vec3(direction.x, select(direction.z, -direction.z, positive), magnitude.y);
        faceNormal = vec2(geometricNormal.x, select(geometricNormal.z, -geometricNormal.z, positive));
    } else {
        let positive = direction.z >= 0.0;
        face = select(5, 4, positive);
        projected = vec3(select(-direction.x, direction.x, positive), direction.y, magnitude.z);
        faceNormal = vec2(select(-geometricNormal.x, geometricNormal.x, positive), geometricNormal.y);
    }

    let near = 0.5;
    if (projected.z <= near) {
        return 1.0;
    }
    let texel = 1.0 / f32(textureDimensions(shadowMaps).x);
    // Both passes project into overlapping faces so near-edge taps stay within their array layer.
    let faceScale = 1.0 - 2.0 * shadowGuardTexels * texel;
    let ndc = projected.xy * (faceScale / projected.z);
    let uv = vec2(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
    let texelPosition = uv / texel;
    let layer = i32(lightIndex) * 6 + face;
    let worldTexel = 2.0 * projected.z * texel / faceScale;
    let depthScale = radius / (radius - near);
    let constantBias = 0.032;
    if (emitterSize <= 0.0) {
        let slope = sqrt(max(0.0, 1.0 - incidence * incidence)) / max(0.25, incidence);
        let receiver = max(near, projected.z - (constantBias + worldTexel * min(4.0, slope) * 1.8));
        let depth = depthScale * (1.0 - near / receiver);
        return filter_shadow(texelPosition, texel, layer, depth, vec2(0.0), pointFilterRadius);
    }

    // Perspective depth is affine over the receiver plane. Offset each tap's reference with it.
    let planeDistance = min(-0.02, dot(geometricNormal, direction));
    let planeSlope = (-2.0 * depthScale * near * texel / (faceScale * planeDistance)) *
        vec2(faceNormal.x, -faceNormal.y);
    let receiverDepth = depthScale * (1.0 - near / projected.z);
    let biasedDepth = depthScale * (1.0 - near / max(near, projected.z - constantBias));
    // The last texel of the overlap covers snapping and bilinear filtering.
    let maxFilterRadius = shadowGuardTexels - 1.0;
    let searchRadius = clamp(emitterSize * ((projected.z - near) / near) / worldTexel,
        1.0, maxFilterRadius);
    let blockerGap = mean_blocker_gap(texelPosition, layer, receiverDepth, receiverDepth - biasedDepth,
        planeSlope, searchRadius);
    // The projected penumbra is proportional to size * (1 / blockerZ - 1 / receiverZ).
    let penumbra = (emitterSize * blockerGap) * (faceScale / (2.0 * near * depthScale * texel));
    let filterRadius = clamp(penumbra, pointFilterRadius, maxFilterRadius);
    // Each bilinear compare covers adjacent texel centers with one depth reference.
    let bilinearBias = abs(planeSlope.x) + abs(planeSlope.y);
    return filter_shadow(texelPosition, texel, layer, biasedDepth - bilinearBias, planeSlope, filterRadius);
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
        let toLight = light.position - position;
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
            visibility = shadow_visibility(i, -toLight, light.radius, light.size, geometricNormal, geometricIncidence);
        }
        if (i < reliefLightCount) {
            visibility *= reliefVisibility[i];
        }
        result += albedo * light.color * (diffuse * falloff * falloff * visibility);
    }

    return vec4(tone_map(result), 1.0);
}
