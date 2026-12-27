// The shared indexed mesh only carries a quad ordinal. Bevy may allocate
// its vertices at a non-zero offset and compact instances differently per view.
import bevy_pbr::render::{mesh_bindings::mesh, mesh_functions, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::VertexOutput;
@else
import bevy_pbr::render::forward_io::VertexOutput;

@group(3) @binding(109) var<storage, read> pages: array<u32>;

fn unpack_rank(rank: u32, table: u32) -> f32 {
    return f32(rank >> 6u) + bitcast<f32>(pages[table + (rank & 63u)]);
}

fn turn(p: vec3<f32>, yaw: u32) -> vec3<f32> {
    let q = select(p, vec3<f32>(-p.z,p.y,p.x), (yaw & 1u) != 0u);
    return select(q, vec3<f32>(-q.x,q.y,-q.z), yaw >= 2u);
}

@vertex
fn vertex(@builtin(instance_index) instance: u32, @builtin(vertex_index) index: u32,
          @location(0) quad: u32) -> VertexOutput {
    var out: VertexOutput;
    let tag = mesh_functions::get_tag(instance);
    let head = tag >> 1u;
    if quad >= pages[head] {
        out.position = vec4<f32>(0.,0.,0.,1.);
        return out;
    }
    let start = pages[head + 1u] + quad * 2u;
    let table = pages[head + 2u];
    let info = pages[head + 3u];
    let yaw = info >> 30u;
    let lo = pages[start];
    let hi = pages[start + 1u];
    let axis = lo >> 30u;
    let positive = (hi & 1048576u) != 0u;
    let u = select(0u, 2u, axis == 0u);
    let v = 3u - axis - u;
    var normal = vec3<f32>(0.);
    normal[axis] = select(-1., 1., positive);
    var tangent = vec3<f32>(0.);
    tangent[u] = select(1.,-1.,(axis == 0u && positive) || (axis == 2u && !positive));
    let across = cross(normal,tangent);
    let corner = (index - mesh[instance].first_vertex_index) & 3u;
    var rank = (vec3<u32>(lo) >> vec3<u32>(0u,10u,20u)) & vec3<u32>(1023u);
    rank[axis] += select(0u,1u,positive);
    rank[u] += select(0u,(hi & 1023u)+1u,(corner == 1u || corner == 2u) == (tangent[u] > 0.));
    rank[v] += select(0u,((hi >> 10u) & 1023u)+1u,(corner >= 2u) == (across[v] > 0.));
    let p = vec3<f32>(unpack_rank(rank.x,table),unpack_rank(rank.y,table),unpack_rank(rank.z,table));
    let material = pages[table + 64u + (hi >> 21u)];
    let uv = vec2<f32>(dot(p,tangent),-dot(p,across));
    let rotated = (material >> 31u) != 0u;
    let local = vec4<f32>(turn(p,yaw),1.);
    let model = mesh_functions::get_world_from_local(instance);
    out.world_position = mesh_functions::mesh_position_local_to_world(model,local);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        out.world_normal = mesh_functions::mesh_normal_local_to_world(turn(normal,yaw),instance);
        @if(VERTEX_TANGENTS) {
            let t = turn(select(tangent,-across,rotated),yaw);
            out.world_tangent = mesh_functions::mesh_tangent_local_to_world(model,vec4<f32>(t,-1.),instance);
        }
    }
    let layer = f32(material & 255u) / 255.;
    let cell = vec3<u32>(clamp(floor(p + normal * 0.001),vec3<f32>(0.),vec3<f32>(15.)));
    let i = cell.x + 16u*cell.z + 256u*cell.y;
    let light = pages[(info & 1073741823u) + (tag & 1u)*1024u + i/4u];
    let lamp = f32((light >> (8u*(i%4u))) & 255u) / 15.;
    @if(ASHFOX_GROUND) {
        out.uv = vec2<f32>(1.);
        out.uv_b = vec2<f32>(1.,layer);
        out.color = vec4<f32>(1.,1.,1.,lamp);
    } @else {
        out.uv = select(uv,vec2<f32>(uv.y,-uv.x),rotated);
        out.uv_b = vec2<f32>(0.);
        out.color = vec4<f32>(1.,1.,1.,layer);
    }
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z,1.);
    }
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
        out.previous_world_position = mesh_functions::get_previous_world_from_local(instance)*local;
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = instance;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(instance,model[3]);
    return out;
}
