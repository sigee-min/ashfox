// This is the original articulated primitive. Only the placement-local
// support table varies between placements, including in the shadow pass.
import bevy_pbr::render::{mesh_functions, skinning, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::{Vertex, VertexOutput, decompress_vertex};
@else
import bevy_pbr::render::forward_io::{Vertex, VertexOutput, decompress_vertex};

@group(3) @binding(109) var<storage,read> supports: array<vec2<u32>>;

@vertex
fn vertex(input: Vertex, @location(9) part: u32) -> VertexOutput {
    var out: VertexOutput;
    let support = supports[part];
    if (support.x & 255u) != 0u {
        out.position = vec4<f32>(0.,0.,0.,1.);
        return out;
    }
    let id = input.instance_index;
    let v = decompress_vertex(input,id);
    let model = mesh_functions::get_world_from_local(id);
    @if(SKINNED)
    let transform = skinning::skin_model(v.joint_indices,v.joint_weights,id);
    @else
    let transform = model;
    let local = vec4<f32>(v.position,1.);
    out.world_position = mesh_functions::mesh_position_local_to_world(transform,local);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        @if(SKINNED)
        out.world_normal = skinning::skin_normals(transform,v.normal);
        @else
        out.world_normal = mesh_functions::mesh_normal_local_to_world(v.normal,id);
        @if(VERTEX_TANGENTS)
        out.world_tangent = mesh_functions::mesh_tangent_local_to_world(transform,v.tangent,id);
    }
    @if(VERTEX_UVS_A)
    out.uv = v.uv;
    @if(VERTEX_UVS_B)
    out.uv_b = v.uv_b;
    @if(!PREPASS_PIPELINE && VERTEX_NORMALS) {
        if part != 0u {
            let n = abs(v.normal);
            let axis = select(select(2u,1u,n.y >= n.z),0u,n.x >= max(n.y,n.z));
            let channel = 2u + axis * 2u + u32(v.normal[axis] > 0.);
            out.uv_b.y = f32((support[channel >> 2u] >> (8u * (channel & 3u))) & 254u) / 254.;
        }
    }
    @if(VERTEX_COLORS)
    out.color = v.color;
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = id;
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z,1.);
    }
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
        out.previous_world_position = mesh_functions::get_previous_world_from_local(id)*local;
    }
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(id,model[3]);
    return out;
}
