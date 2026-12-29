// Each native mesh instance addresses a block of up to 128 clusters of 32 quads.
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
@group(3) @binding(107) var<storage, read> corners: array<vec4<u32>>;

struct Row { at: vec4<f32>, turn: vec4<f32> }
@group(3) @binding(108) var<storage, read> rows: array<Row>;
@vertex
fn vertex(@builtin(instance_index) instance: u32, @location(0) ordinal: vec3<f32>) -> VertexOutput {
    let tag = mesh_functions::get_tag(instance);
    let offset = min(u32(ordinal.x), ((tag & 127u) + 1u) * 128u - 1u);
    let index = (tag >> 7u) + offset / 128u;
    let row = rows[index];
    let source = bitcast<u32>(row.at.w);
    var out: VertexOutput;
    let flags = bitcast<u32>(row.turn.w);
    let backToHeader = flags & 127u;
    if backToHeader == 0u || rows[index - backToHeader].turn.z == 0.0 {
        out.position = vec4<f32>(0., 0., 0., 1.);
        return out;
    }
    let i = offset % 128u;
    let back = corners[(source + 1u) * 4u + i / 4u][i % 4u];
    let at = (source - back) * 4u;
    let v = Corner(bitcast<vec4<f32>>(corners[at]), bitcast<vec4<f32>>(corners[at + 1u]),
        bitcast<vec4<f32>>(corners[at + 2u]), bitcast<vec4<f32>>(corners[at + 3u]));
    let p = row.turn.xyz;
    let s = 2.0 / (1.0 + dot(p, p));
    let q = vec4<f32>(p * s, s - 1.0);
    let rotation = mat3x3<f32>(
        vec3<f32>(1.,0.,0.) + 2. * (q.x * q.xyz + q.w * vec3<f32>(0.,q.z,-q.y) - vec3<f32>(dot(q.xyz,q.xyz),0.,0.)),
        vec3<f32>(0.,1.,0.) + 2. * (q.y * q.xyz + q.w * vec3<f32>(-q.z,0.,q.x) - vec3<f32>(0.,dot(q.xyz,q.xyz),0.)),
        vec3<f32>(0.,0.,1.) + 2. * (q.z * q.xyz + q.w * vec3<f32>(q.y,-q.x,0.) - vec3<f32>(0.,0.,dot(q.xyz,q.xyz))));
    let origin = vec4<f32>(rows[index - backToHeader].at.xyz, 0.0);
    var model = mesh_functions::get_world_from_local(instance);
    model[3] += origin;
    let local = vec4<f32>(rotation * v.position.xyz + row.at.xyz, 1.0);
    let sway = abs(v.tangent.w) - 1.0;
    out.world_position = flora_position(model, local, sway, globals.time);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        out.world_normal = mesh_functions::mesh_normal_local_to_world(rotation * v.normal.xyz, instance);
        out.world_tangent = mesh_functions::mesh_tangent_local_to_world(model, vec4<f32>(rotation * v.tangent.xyz, sign(v.tangent.w)), instance);
    }
    out.uv = vec2<f32>(v.position.w, v.normal.w);
    out.color = v.color;
    // A 64-byte corner in a u32-sized storage binding needs at most 26 bits.
    // Keep each interpolated channel within 20 bits, including the light and switch.
    let high = f32(source >> 12u);
    let light = (flags >> 7u) & 65535u;
    out.uv_b = vec2<f32>(f32(source & 4095u), high)
        + vec2<f32>(4096. * f32(light & 255u), 16384. * f32((flags >> 30u) | ((light >> 8u) << 2u)));
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z, 1.0);
    }
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
        var previous = mesh_functions::get_previous_world_from_local(instance);
        previous[3] += origin;
        out.previous_world_position = flora_position(previous, local, sway, globals.time - globals.delta_time);
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = instance;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(instance, model[3]);
    return out;
}
