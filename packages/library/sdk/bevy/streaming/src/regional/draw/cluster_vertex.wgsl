// Each native mesh instance holds one 32-quad cluster in the world buffer.
// The mesh tag survives CPU batching, GPU compaction and shadow-view culling.
import bevy_pbr::render::{mesh_functions, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::VertexOutput;
@else
import bevy_pbr::render::forward_io::VertexOutput;

struct Corner {
    position: vec4<f32>,
    normal: vec4<f32>,
    tangent: vec4<f32>,
    color: vec4<f32>,
}
@group(3) @binding(107) var<storage, read> corners: array<Corner>;

@vertex
fn vertex(@builtin(instance_index) instance: u32, @location(0) ordinal: vec3<f32>) -> VertexOutput {
    let v = corners[mesh_functions::get_tag(instance) + 1u + u32(ordinal.x)];
    let model = mesh_functions::get_world_from_local(instance);
    let local = vec4<f32>(v.position.xyz, 1.0);
    var out: VertexOutput;
    out.world_position = mesh_functions::mesh_position_local_to_world(model, local);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        out.world_normal = mesh_functions::mesh_normal_local_to_world(v.normal.xyz, instance);
        out.world_tangent = mesh_functions::mesh_tangent_local_to_world(model, v.tangent, instance);
    }
    out.uv = vec2<f32>(v.position.w, v.normal.w);
    out.color = v.color;
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z, 1.0);
    }
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
        let previous = mesh_functions::get_previous_world_from_local(instance);
        out.previous_world_position = mesh_functions::mesh_position_local_to_world(previous, local);
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = instance;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(instance, model[3]);
    return out;
}
