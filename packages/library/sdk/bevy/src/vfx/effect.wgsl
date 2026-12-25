import bevy_pbr::render::{
    forward_io::{Vertex, decompress_vertex},
    mesh_functions::{get_tag, get_world_from_local},
    mesh_view_bindings::view,
};
@if(TONEMAP_IN_SHADER) import bevy_core_pipeline::tonemapping::tone_mapping;

@group(3) @binding(0) var atlas: texture_2d<f32>;
@group(3) @binding(1) var linear_sampler: sampler;
@group(3) @binding(2) var<storage,read> keys: array<vec4f>;
@group(3) @binding(3) var<storage,read> clocks: array<f32>;
@group(3) @binding(4) var<uniform> tint_count: vec4f;

struct Varyings {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
    @location(1) color: vec4f,
    @location(2) frame: f32,
}

fn fraction(t: f32, start: f32, end: f32) -> f32 {
    return saturate((t-start) / max(end-start, 1e-7));
}

// The exporter stores monotonically timed runs of position and scale keys.
// Keep the segment for the projected streak direction as well as interpolation.
struct Sample {
    value: vec3f,
    delta: vec3f,
}

fn sample_run(start: u32, end: u32, t: f32) -> Sample {
    var left = start;
    var right = end-1u;
    while left+1u < right {
        let pivot = (left+right) >> 1u;
        if keys[pivot].w > t { right = pivot; } else { left = pivot; }
    }
    let a = keys[left];
    let b = keys[right];
    return Sample(mix(a.xyz,b.xyz,fraction(t,a.w,b.w)), b.xyz-a.xyz);
}

fn opacity(age: f32, stops: u32) -> f32 {
    if stops == 0u { return 1.0; }
    var value = keys[2].y;
    for (var i = 3u; i < stops+2u; i++) {
        let stop = keys[i];
        if age <= stop.x {
            var f = fraction(age, keys[i-1u].x, stop.x);
            switch u32(stop.z) {
                case 1u: { f *= f; }
                case 2u: { f = 1.0-(1.0-f)*(1.0-f); }
                case 3u: { f = smoothstep(0.0,1.0,f); }
                case 4u: { f = pow(f,0.38); }
                default: {}
            }
            return mix(value,stop.y,f);
        }
        value = stop.y;
    }
    return value;
}

@vertex
fn vertex(input: Vertex) -> Varyings {
    let instance = input.instance_index;
    let v = decompress_vertex(input, instance);
    let model = get_world_from_local(instance);
    let tag = get_tag(instance);
    let capacity = u32(tint_count.w);
    let t = clocks[tag / capacity];
    let header = keys[0];
    let stops = u32(header.z);
    var out: Varyings;
    if header.w == 0.0 {
        if t < header.x || t > header.y { return out; }
        let age = fraction(t,header.x,header.y);
        out.position = view.clip_from_world * model * vec4f(v.position,1.0);
        out.color = vec4f(tint_count.rgb,opacity(age,stops));
        out.frame = age * (keys[1].z-1.0);
        out.uv = v.uv;
        return out;
    }

    let index = 2u+stops+2u*(tag % capacity);
    let run = keys[index];
    let motion = keys[index+1u];
    // The host already wrapped the clip. Only births straddling zero need adjusting.
    let elapsed = t-run.w+select(0.0,header.x,t<run.w);
    let lifetime = motion.x-run.w;
    if elapsed < 0.0 || elapsed >= lifetime { return out; }
    let progress = elapsed/lifetime*f32(stops-1u);
    let stop = u32(progress)+2u;
    out.color = vec4f(mix(keys[stop].rgb,keys[min(stop+1u,stops+1u)].rgb,fract(progress))*tint_count.rgb,1.0);

    let center = sample_run(u32(run.x),u32(run.y),t);
    let scale = sample_run(u32(run.y),u32(run.z),t);
    let local_view = view.view_from_world * model;
    let direction = (local_view*vec4f(center.delta,0.0)).xy;
    var axis = vec2f(0.0,1.0);
    if length(direction)>1e-5 { axis = normalize(direction); }
    let spin = motion.y*elapsed;
    let rotation = mat2x2f(cos(spin),sin(spin),-sin(spin),cos(spin));
    let basis = mat2x2f(axis.y,-axis.x,axis.x,axis.y);
    let offset = basis*rotation*(scale.value.xy*v.position.xy)*0.5*header.w*length(model[1].xyz);
    let origin = local_view*vec4f(center.value*header.w,1.0);
    out.position = view.clip_from_view*(origin+vec4f(offset,0.0,0.0));
    out.uv = v.position.xy*0.5+0.5;
    return out;
}

fn texel(frame: f32, uv: vec2f) -> vec4f {
    let grid = keys[1].xy;
    let half_pixel = 0.5*grid/vec2f(textureDimensions(atlas));
    let cell = vec2f(frame%grid.x,floor(frame/grid.x));
    return textureSample(atlas,linear_sampler,(cell+clamp(uv,half_pixel,1.0-half_pixel))/grid);
}

@fragment
fn fragment(v: Varyings) -> @location(0) vec4f {
    let first = floor(v.frame);
    var color = texel(first,v.uv);
    if keys[1].z > 1.0 {
        color = mix(color,texel(ceil(v.frame),v.uv),fract(v.frame));
    }
    color *= v.color;
    @if(TONEMAP_IN_SHADER) { color = tone_mapping(color,view.color_grading); }
    // Bevy routes Add through its premultiplied pipeline. Blend takes straight RGBA.
    @if(BLEND_PREMULTIPLIED_ALPHA) { color = vec4f(color.rgb*color.a,0.0); }
    return color;
}
