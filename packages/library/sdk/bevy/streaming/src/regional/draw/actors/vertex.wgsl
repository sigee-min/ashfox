import bevy_pbr::render::{mesh_functions, view_transformations::position_world_to_clip};
@if(PREPASS_PIPELINE)
import bevy_pbr::prepass::io::VertexOutput;
@else
import bevy_pbr::render::forward_io::VertexOutput;

@group(3) @binding(107) var poses: texture_2d<f32>;
@group(3) @binding(108) var<uniform> direction_scale: vec4<f32>;
@group(3) @binding(109) var<storage, read> frames: array<vec2<f32>>;

// Each rigid vertex addresses one joint. Columns here are rows on the wire.
fn rows(x: u32, y: u32) -> mat3x4<f32> {
    return mat3x4<f32>(
        textureLoad(poses, vec2<u32>(x, y), 0),
        textureLoad(poses, vec2<u32>(x + 1u, y), 0),
        textureLoad(poses, vec2<u32>(x + 2u, y), 0));
}

fn pose(x: u32, frame: f32) -> mat3x4<f32> {
    let y = u32(frame);
    let a = rows(x, y);
    let t = fract(frame);
    if t == 0.0 || all(a[0].xyz == vec3<f32>(0.0)) { return a; }
    var b = rows(x, y + 1u);
    if all(b[0].xyz == vec3<f32>(0.0)) {
        // Keep the outgoing expression visible until the step. Its moving
        // parent is sampled through the incoming sibling in the same panel.
        let size = textureDimensions(poses);
        let panel = textureLoad(poses, vec2<u32>(x, size.y - 1u), 0);
        if panel.z != -2.0 { return a; }
        let link = u32(dot(panel.xyw, vec3<f32>(256.,65536.,16777216.))) + y + 1u;
        let entry = textureLoad(poses, vec2<u32>(link % size.x, link / size.x), 0);
        if entry.z != 1.0 { return a; }
        b = rows(3u * u32(dot(entry.xy, vec2<f32>(256.,65536.))), y + 1u);
    }
    return a * (1.0 - t) + b * t;
}

struct Input {
    @builtin(instance_index) instance: u32,
    @location(0) position: vec3<f32>,
    @location(1) normal: vec3<f32>,
    @location(2) uv: vec2<f32>,
    @if(VERTEX_TANGENTS)
    @location(4) tangent: vec4<f32>,
    @if(VERTEX_COLORS)
    @location(5) color: vec4<f32>,
    @location(6) joints: vec4<u32>,
}

@vertex
fn vertex(v: Input) -> VertexOutput {
    let f = frames[(mesh_functions::get_tag(v.instance) & 0x7fffffffu) >> 8u];
    let x = v.joints.x * 3u;
    let m = pose(x, f.x);
    let model = mesh_functions::get_world_from_local(v.instance);
    let p = vec4<f32>(v.position, 1.);
    var out: VertexOutput;
    out.world_position = model * vec4<f32>(p * m, 1.);
    out.position = position_world_to_clip(out.world_position.xyz);
    @if(!PREPASS_PIPELINE || NORMAL_PREPASS_OR_DEFERRED_PREPASS) {
        let a = m[0].xyz * direction_scale.xyz;
        let b = m[1].xyz * direction_scale.xyz;
        let c = m[2].xyz * direction_scale.xyz;
        let cof = mat3x3<f32>(cross(b,c), cross(c,a), cross(a,b));
        let n = v.normal * cof * sign(dot(a, cof[0]));
        out.world_normal = mesh_functions::mesh_normal_local_to_world(select(n,v.normal,all(n==vec3<f32>(0.))), v.instance);
        @if(VERTEX_TANGENTS) {
            let tangent = v.tangent.xyz * mat3x3<f32>(a,b,c);
            out.world_tangent = mesh_functions::mesh_tangent_local_to_world(model,vec4<f32>(select(tangent,v.tangent.xyz,all(tangent==vec3<f32>(0.))), v.tangent.w),v.instance);
        }
    }
    out.uv = v.uv;
    @if(VERTEX_COLORS)
    out.color = v.color;
    @if(PREPASS_PIPELINE && MOTION_VECTOR_PREPASS) {
        let previous = mesh_functions::get_previous_world_from_local(v.instance);
        out.previous_world_position = previous * vec4<f32>(p * pose(x,f.y), 1.);
    }
    @if(PREPASS_PIPELINE && UNCLIPPED_DEPTH_ORTHO_EMULATION) {
        out.unclipped_depth = out.position.z;
        out.position.z = min(out.position.z, 1.);
    }
    @if(VERTEX_OUTPUT_INSTANCE_INDEX)
    out.instance_index = v.instance;
    @if(VISIBILITY_RANGE_DITHER)
    out.visibility_range_dither = mesh_functions::get_visibility_range_dither_level(v.instance,model[3]);
    return out;
}
