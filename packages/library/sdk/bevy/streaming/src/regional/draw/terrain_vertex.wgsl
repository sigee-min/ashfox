import bevy_pbr::render::{mesh_functions, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::VertexOutput;
@else
import bevy_pbr::render::forward_io::VertexOutput;

struct TerrainVertex {
    @builtin(instance_index) instance: u32,
    @location(0) grid: vec4<i32>,
    @location(1) face: vec4<i32>,
    @location(2) surface: vec2<u32>,
    @location(3) sky: vec2<u32>,
    @location(4) light: vec2<u32>,
}

@vertex
fn vertex(v: TerrainVertex) -> VertexOutput {
    var out: VertexOutput;
    // MeshTag carries the exact vertical scale of the node. The other axes
    // grow by a power of two, leaving the model and normal matrices untouched.
    let up = bitcast<f32>(mesh_functions::get_tag(v.instance));
    let across = up * f32(1u << u32(v.grid.w));
    let grid = max(vec3<f32>(v.grid.xyz) / 32767.0, vec3<f32>(-1.0));
    let local = vec4<f32>(grid * vec3<f32>(across, up, across), 1.0);
    let model = mesh_functions::get_world_from_local(v.instance);
    out.world_position = mesh_functions::mesh_position_local_to_world(model, local);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        let normal = max(vec3<f32>(v.face.xyz) / 127.0, vec3<f32>(-1.0));
        out.world_normal = mesh_functions::mesh_normal_local_to_world(normal, v.instance);
    }
    out.uv = vec2<f32>(v.sky) / 255.0;
    out.uv_b = vec2<f32>(v.surface) / 65535.0;
    let tint = (vec3<u32>(v.light.x) >> vec3<u32>(0u, 2u, 4u)) & vec3<u32>(3u);
    let lamp = select(0.0, min(f32(v.light.y) / 30.0, 1.0), v.grid.w > 0);
    out.color = vec4<f32>(1.0 + vec3<f32>(tint) * 0.175, lamp);
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z, 1.0);
    }
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
        let previous = mesh_functions::get_previous_world_from_local(v.instance);
        out.previous_world_position = mesh_functions::mesh_position_local_to_world(previous, local);
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = v.instance;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(v.instance, model[3]);
    return out;
}
