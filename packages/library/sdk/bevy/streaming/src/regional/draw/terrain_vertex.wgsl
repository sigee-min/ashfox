import bevy_pbr::render::{mesh_functions, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::VertexOutput;
@else
import bevy_pbr::render::forward_io::VertexOutput;

struct TerrainFrame {
    lamp: vec4<f32>,
    tint: vec4<f32>,
    layers: array<vec4<f32>, 765>,
    glow: array<vec4<f32>, 255>,
}
@group(3) @binding(100) var<uniform> frame: TerrainFrame;

struct TerrainVertex {
    @builtin(instance_index) instance: u32,
    @location(0) grid: vec4<i32>,
    @location(1) surface: vec2<u32>,
    @location(2) light: vec4<u32>,
    @location(3) bank: vec2<u32>,
}

@vertex
fn vertex(v: TerrainVertex) -> VertexOutput {
    var out: VertexOutput;
    // MeshTag carries the exact vertical scale of the node. The other axes
    // grow by a power of two, leaving the model and normal matrices untouched.
    let up = bitcast<f32>(mesh_functions::get_tag(v.instance));
    let flags = u32(v.grid.w) & 65535u;
    let level = (flags >> 3u) & 31u;
    let across = up * f32(1u << level);
    let grid = max(vec3<f32>(v.grid.xyz) / 32767.0, vec3<f32>(-1.0));
    let tile = (vec2<i32>(i32(v.surface.y)) << vec2<u32>(24u, 16u)) >> vec2<u32>(24u);
    let origin = vec3<f32>(f32(tile.x), 0.0, f32(tile.y)) * (frame.tint.w * f32(1u << level));
    let local = vec4<f32>(grid * vec3<f32>(across, up, across), 1.0);
    var model = mesh_functions::get_world_from_local(v.instance);
    model[3] += vec4<f32>(origin, 0.0);
    out.world_position = mesh_functions::mesh_position_local_to_world(model, local);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        let axis = (flags & 7u) >> 1u;
        var normal = vec3<f32>(0.0);
        normal[axis] = select(1.0, -1.0, (flags & 1u) != 0u);
        out.world_normal = mesh_functions::mesh_normal_local_to_world(normal, v.instance);
    }
    @if(!PREPASS_PIPELINE) {
        // Terrain derives its tangent frame from the block axis. Use the free
        // forward tangent varying for premultiplied bank height and coverage.
        let coverage = f32(v.bank.y);
        let height = (f32(v.bank.x) - 32767.0) * up / 32767.0 + model[3].y;
        out.world_tangent = vec4<f32>(height * coverage, coverage, 0.0, 0.0);
    }
    out.uv = vec2<f32>(v.light.xy) / 255.0;
    // V + Y is constant across a wall, including the clipped part of a surface block.
    let phase = (i32(v.surface.x & 255u) + i32(round(local.y * 256.0))) & 255;
    let contact = f32(v.surface.x >> 8u) / 256.0;
    out.uv_b = vec2<f32>(contact, f32((flags & 65280u) | u32(phase)));
    let tint = (vec3<u32>(v.light.z) >> vec3<u32>(0u, 2u, 4u)) & vec3<u32>(3u);
    let lamp = select(0.0, min(f32(v.light.w) / 30.0, 1.0), level > 0u);
    out.color = vec4<f32>(1.0 + vec3<f32>(tint) * 0.175, lamp);
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z, 1.0);
    }
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
        var previous = mesh_functions::get_previous_world_from_local(v.instance);
        previous[3] += vec4<f32>(origin, 0.0);
        out.previous_world_position = mesh_functions::mesh_position_local_to_world(previous, local);
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = v.instance;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(v.instance, model[3]);
    return out;
}
