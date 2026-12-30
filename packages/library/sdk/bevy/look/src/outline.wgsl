import bevy_pbr::render::{
    forward_io::{Vertex, decompress_vertex},
    mesh_functions, mesh_view_bindings::view, skinning,
    pbr_bindings::{material,base_color_texture,base_color_sampler},
    view_transformations::position_world_to_clip,
};

struct StrokeVertex {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
}

@vertex
fn vertex(input: Vertex) -> StrokeVertex {
    let vertex = decompress_vertex(input, input.instance_index);
    @if(SKINNED)
    let model = skinning::skin_model(vertex.joint_indices, vertex.joint_weights, input.instance_index);
    @else
    let model = mesh_functions::get_world_from_local(input.instance_index);
    let position = mesh_functions::mesh_position_local_to_world(model, vec4(vertex.position, 1.0));
    let p = position_world_to_clip(position.xyz);
    let angle = f32(mesh_functions::get_tag(input.instance_index)) * 0.392699082;
    let offset = vec2(cos(angle), sin(angle)) * 2.0 * fx.stroke.x * p.w / view.viewport.zw;
    return StrokeVertex(vec4(p.xy + offset, p.zw), vertex.uv);
}

@fragment
fn fragment(input: StrokeVertex) -> @location(0) vec4<f32> {
    let uv = scroll_surface(input.uv);
    let alpha = textureSample(base_color_texture,base_color_sampler,uv).a * material.base_color.a;
    if mask_coverage(alpha, material.alpha_cutoff) == 0.0 { discard; }
    _ = dissolve_edge(uv);
    return vec4(fx.stroke.yzw, 1.0);
}
