// Each native mesh instance addresses a block of up to 32 clusters of 32 quads.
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

struct Row { at: vec4<f32>, turn: vec4<f32> }
@group(3) @binding(108) var<storage, read> rows: array<Row>;
@vertex
fn vertex(@builtin(instance_index) instance: u32, @location(0) ordinal: vec3<f32>) -> VertexOutput {
    let tag = mesh_functions::get_tag(instance);
    let offset = min(u32(ordinal.x), ((tag & 31u) + 1u) * 192u - 1u);
    let row = rows[(tag >> 5u) + offset / 192u];
    let source = bitcast<u32>(row.at.w);
    let v = corners[source + 1u + offset % 192u];
    let axis = vec3<f32>(row.turn.x, 0., row.turn.y);
    let rotation = mat3x3<f32>(axis,vec3<f32>(0.,1.,0.),vec3<f32>(-axis.z,0.,axis.x));
    let model = mesh_functions::get_world_from_local(instance);
    let local = vec4<f32>(rotation * v.position.xyz + row.at.xyz, 1.0);
    var out: VertexOutput;
    out.world_position = mesh_functions::mesh_position_local_to_world(model, local);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        out.world_normal = mesh_functions::mesh_normal_local_to_world(rotation * v.normal.xyz, instance);
        out.world_tangent = mesh_functions::mesh_tangent_local_to_world(model, vec4<f32>(rotation * v.tangent.xyz, v.tangent.w), instance);
    }
    out.uv = vec2<f32>(v.position.w, v.normal.w);
    out.color = v.color;
    out.uv_b = vec2<f32>(f32(source & 65535u), f32(source >> 16u));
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
