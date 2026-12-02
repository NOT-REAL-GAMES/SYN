struct VertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) worldPosition: vec3<f32>,
}

struct Model {
    matrix: mat4x4<f32>,
    normalMatrix: mat4x4<f32>,
}

struct Camera {
    viewProjection: mat4x4<f32>,
    position: vec4<f32>,
}

@group(0) @binding(0) var<uniform> model: Model;
@group(2) @binding(0) var<uniform> camera: Camera;

@vertex
fn main(
    @location(0) position: vec3<f32>,
    @location(1) uv: vec2<f32>,
    @location(2) normal: vec3<f32>,
) -> VertexOutput {
    var out: VertexOutput;
    let worldPosition = model.matrix * vec4(position, 1.0);
    out.position = camera.viewProjection * worldPosition;
    out.uv = uv;
    out.normal = (model.normalMatrix * vec4(normal, 0.0)).xyz;
    out.worldPosition = worldPosition.xyz;
    return out;
}
