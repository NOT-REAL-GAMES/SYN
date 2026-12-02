struct LightData {
    position: vec3<f32>,
    size: f32,
    color: vec3<f32>,
    radius: f32,
}

struct LightsBuffer {
    lights: array<LightData>,
}

@group(0) @binding(0) var<uniform> modelMatrix: mat4x4<f32>;
@group(1) @binding(0) var<storage, read> lightsBuffer: LightsBuffer;

override faceScale: f32;

// These axes match the lookup in deferred.frag. The third component is
// the distance along the face's forward axis, used as clip-space w.
fn face_space(direction: vec3<f32>, face: u32) -> vec3<f32> {
    switch face {
        case 0u: { return vec3(-direction.z, direction.y, direction.x); }
        case 1u: { return vec3(direction.z, direction.y, -direction.x); }
        case 2u: { return vec3(direction.x, -direction.z, direction.y); }
        case 3u: { return vec3(direction.x, direction.z, -direction.y); }
        case 4u: { return vec3(direction.x, direction.y, direction.z); }
        default: { return vec3(-direction.x, direction.y, -direction.z); }
    }
}

@vertex
fn main(
    @location(0) position: vec3<f32>,
    @builtin(instance_index) layer: u32,
) -> @builtin(position) vec4<f32> {
    let light = lightsBuffer.lights[layer / 6u];
    let worldPosition = (modelMatrix * vec4(position, 1.0)).xyz;
    let projected = face_space(worldPosition - light.position, layer % 6u);
    let near = 0.5;
    let clipDepth = (projected.z - near) * light.radius / (light.radius - near);
    return vec4(projected.xy * faceScale, clipDepth, projected.z);
}
