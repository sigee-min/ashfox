import bevy_pbr::render::{
    forward_io::{Vertex, decompress_vertex},
    mesh_functions::{get_tag, get_world_from_local, mesh_normal_local_to_world},
    mesh_view_bindings::view,
};
@if(DISTANCE_FOG) import bevy_pbr::render::{mesh_view_bindings::fog, fog::atmospheric_fog};
@if(FLASH_DEPTH && MULTISAMPLED) import bevy_pbr::render::mesh_view_bindings::depth_prepass_texture;
@if(FLASH_DEPTH) import bevy_pbr::prepass::utils::prepass_depth;
@if(TONEMAP_IN_SHADER) import bevy_core_pipeline::tonemapping::tone_mapping;

@group(3) @binding(0) var atlas: texture_2d<f32>;
@group(3) @binding(1) var linear_sampler: sampler;
@group(3) @binding(2) var<storage,read> keys: array<vec4f>;
@group(3) @binding(3) var<storage,read> clocks: array<vec4f>;
@group(3) @binding(4) var<uniform> tint_count: vec4f;

struct Varyings {
    @builtin(position) position: vec4f,
    @location(0) uv: vec2f,
    @location(1) color: vec4f,
    @location(2) age: f32,
    @location(4) eye: vec3f,
    @location(5) normal: vec3f,
    @location(3) hue: f32,
    @if(FLIPBOOK) @location(6) next_uv: vec2f,
    @if(BLEND_PREMULTIPLIED_ALPHA) @location(7) @interpolate(flat) copies: f32,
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

fn curve(age: f32, first: u32, stops: u32) -> f32 {
    if stops == 0u { return 1.0; }
    var value = keys[first].y;
    for (var i = first+1u; i < stops+first; i++) {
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

fn orientation(start:u32,end:u32,t:f32) -> vec4f {
    var lo = 0u;
    var hi = (end-start)/2u-1u;
    while lo+1u < hi {
        let mid = (lo+hi)>>1u;
        if keys[start+2u*mid+1u].x <= t { lo = mid; } else { hi = mid; }
    }
    let left = start+2u*lo;
    let right = start+2u*hi;
    let f = fraction(t,keys[left+1u].x,keys[right+1u].x);
    let a = keys[left];
    let b = keys[right];
    return normalize(mix(a,select(b,-b,dot(a,b)<0.0),f));
}

fn rotate_piece(q:vec4f,p:vec3f) -> vec3f {
    return p+2.0*cross(q.xyz,cross(q.xyz,p)+q.w*p);
}

@vertex
fn vertex(input: Vertex) -> Varyings {
    let instance = input.instance_index;
    let v = decompress_vertex(input, instance);
    let model = get_world_from_local(instance);
    let tag = get_tag(instance);
    let capacity = u32(tint_count.w);
    let state = clocks[tag / capacity];
    let t = state.x;
    let header = keys[0];
    let stops = u32(header.z);
    let gains = u32(keys[1].w);
    var out: Varyings;
    @if(BLEND_PREMULTIPLIED_ALPHA) {
        if state.w == 0.0 { return out; }
        out.copies = state.w;
    }
    out.hue = state.z;
    if header.w == 0.0 {
        if t < header.x || t > header.y { return out; }
        let age = fraction(t,header.x,header.y);
        let local = view.view_from_world * model;
        var point = local * vec4f(v.position,1.0);
        if keys[1].y > 0.5 {
            let extent = vec2f(length(model[0].xyz),length(model[1].xyz));
            point = local[3]+vec4f(v.position.xy*extent,0.0,0.0);
        }
        out.eye = -point.xyz;
        out.normal = (view.view_from_world*vec4f(mesh_normal_local_to_world(v.normal,instance),0.0)).xyz;
        out.position = view.clip_from_view * point;
        out.color = vec4f(tint_count.rgb*state.y*curve(age,2u+stops,gains),curve(age,2u,stops));
        out.age = age;
        out.uv = v.uv;
        return out;
    }

    let index = 2u+stops+gains+2u*(tag % capacity);
    let run = keys[index];
    let motion = keys[index+1u];
    // The host already wrapped the clip. Only births straddling zero need adjusting.
    let elapsed = t-run.w+select(0.0,header.x,t<run.w);
    let lifetime = motion.x-run.w;
    if elapsed < 0.0 || elapsed >= lifetime { return out; }
    let progress = elapsed/lifetime*f32(stops-1u);
    let stop = u32(progress)+2u;
    out.color = vec4f(mix(keys[stop].rgb,keys[min(stop+1u,stops+1u)].rgb,fract(progress))*tint_count.rgb*state.y*curve(elapsed/lifetime,2u+stops,gains),1.0);

    let center = sample_run(u32(run.x),u32(run.y),t);
    let scale = sample_run(u32(run.y),u32(run.z),t);
    let local_view = view.view_from_world * model;
    if keys[1].z < 0.0 {
        let q = orientation(u32(run.z),u32(motion.z),t);
        let p = center.value+rotate_piece(q,v.position*scale.value)*0.5;
        let n = rotate_piece(q,v.normal/max(scale.value,vec3f(1e-7)));
        let normal = normalize(mesh_normal_local_to_world(n,instance));
        let light = 0.52+0.62*max(0.0,dot(normal,normalize(vec3f(-0.4,0.9,0.35))));
        out.color *= vec4f(vec3f(light),1.0);
        let point = local_view*vec4f(p*header.w,1.0);
        out.eye = -point.xyz;
        out.position = view.clip_from_view*point;
        out.uv = v.uv;
        return out;
    }
    let direction = (local_view*vec4f(center.delta,0.0)).xy;
    var axis = vec2f(0.0,1.0);
    if length(direction)>1e-5 { axis = normalize(direction); }
    let spin = motion.y*elapsed;
    let rotation = mat2x2f(cos(spin),sin(spin),-sin(spin),cos(spin));
    let basis = mat2x2f(axis.y,-axis.x,axis.x,axis.y);
    let offset = basis*rotation*(scale.value.xy*v.position.xy)*0.5*header.w*length(model[1].xyz);
    let origin = local_view*vec4f(center.value*header.w,1.0);
    let point = origin+vec4f(offset,0.0,0.0);
    out.eye = -point.xyz;
    out.age = elapsed/lifetime;
    out.position = view.clip_from_view*point;
    out.uv = v.position.xy*0.5+0.5;
    @if(FLIPBOOK) {
        let size = vec2f(textureDimensions(atlas));
        let cell = (vec2f(1.5)+out.uv*(size*0.5-3.0))/size;
        let frame = saturate(out.age)*3.0;
        let i = u32(frame);
        let j = min(3u,i+1u);
        out.uv = cell+vec2f(vec2u(i%2u,i/2u))*0.5;
        out.next_uv = cell+vec2f(vec2u(j%2u,j/2u))*0.5;
        out.color.a *= 1.0-smoothstep(0.35,1.0,out.age);
        out.age = fract(frame);
    }
    return out;
}

// @ashfox:generated-start erosion
// Generated from packages/library/sdk/shader-core/erosion.core.glsl (wgsl); do not edit.
// Sample a moving field at fixed sprite texel centres, independent of screen scale.
fn ashfoxFeature(p: vec2<f32>) -> vec2<f32> {
  var h: vec3<f32> = fract(p.xyx * vec3<f32>(0.1031, 0.1030, 0.0973));
  h += vec3<f32>(dot(h, h.yzx + vec3<f32>(33.33, 33.33, 33.33)));
  return fract((h.xx + h.yz) * h.zy);
}

fn ashfoxCellDistance(p: vec2<f32>) -> f32 {
  var nearest: f32 = 2.0;
  for (var y: i32 = 0; y < 3; y += 1) {
    for (var x: i32 = 0; x < 3; x += 1) {
      var cell: vec2<f32> = floor(p) + vec2<f32>(f32(x) - 1.0, f32(y) - 1.0);
      var delta: vec2<f32> = cell + ashfoxFeature(cell) - p;
      nearest = min(nearest, dot(delta, delta));
    }
  }
  return sqrt(nearest);
}

fn ashfoxCorner(cell: vec2<f32>, offset: vec2<f32>) -> f32 {
  var g: vec2<f32> = ashfoxFeature(cell) * 2.0 - vec2<f32>(1.0, 1.0);
  var w: f32 = max(0.5 - dot(offset, offset), 0.0);
  return w * w * w * w * dot(g, offset);
}

fn ashfoxSimplex(p: vec2<f32>) -> f32 {
  var cell: vec2<f32> = floor(p + vec2<f32>(0.3660254, 0.3660254) * (p.x + p.y));
  var a: vec2<f32> = p - cell + vec2<f32>(0.21132487, 0.21132487) * (cell.x + cell.y);
  var stepDir: vec2<f32> = vec2<f32>(0.0, 1.0);
  if (a.x > a.y) { stepDir = vec2<f32>(1.0, 0.0); }
  var n: f32 = ashfoxCorner(cell, a);
  n += ashfoxCorner(cell + stepDir, a - stepDir + vec2<f32>(0.21132487, 0.21132487));
  n += ashfoxCorner(cell + vec2<f32>(1.0, 1.0), a - vec2<f32>(0.57735027, 0.57735027));
  return 0.5 + 43.0 * n;
}

fn ashfoxErode(texel: vec4<f32>, uv: vec2<f32>, age: f32, controls: vec3<f32>, glow: vec4<f32>, axis: vec4<f32>, facing: f32) -> vec4<f32> {
  var seed: vec2<f32> = vec2<f32>(glow.w, axis.z);
  var scroll: vec2<f32> = vec2<f32>(0.87, -1.63) * age;
  var p: vec2<f32> = uv * 6.0 + scroll + ashfoxFeature(seed) * 93.0;
  var d: vec2<f32> = uv - vec2<f32>(0.5, 0.5);
  var field: f32 = 0.0;
  if (controls.x == 1.0) {
    field = ashfoxCellDistance(p);
  } else {
    var n: f32 = ashfoxSimplex(p);
    field = n;
    if (controls.x == 3.0) { field = 0.5 + dot(d, axis.xy) + (n - 0.5) * 0.32; }
    if (controls.x == 4.0) { field = 1.0 - length(d) * 1.55 + (n - 0.5) * 0.42; }
  }
  var width: f32 = controls.z;
  var margin: f32 = clamp(field, 0.0, 1.0) - mix(-width, 1.0, age);
  var coverage: f32 = smoothstep(0.0, width, margin);
  var edge: f32 = 1.0 - smoothstep(width, 2.0 * width, margin);
  var rim: f32 = pow(clamp(1.0 - abs(facing), 0.0, 1.0), 5.0);
  return vec4<f32>(texel.rgb + glow.rgb * (2.5 * edge + 0.35 * rim), texel.a * coverage);
}

fn ashfoxContact(raw: f32, ndc: f32, zw: vec4<f32>, depth: f32, nearDepth: f32) -> f32 {
  var w: f32 = ndc * zw.y + zw.w;
  var fade: f32 = smoothstep(nearDepth, nearDepth + 0.06, depth);
  if (raw == 0.0 || abs(w) < 1e-8) { return fade; }
  var scene: f32 = -(ndc * zw.x + zw.z) / w;
  return fade * smoothstep(0.0, 0.085, scene - depth);
}
// @ashfox:generated-end erosion

@fragment
fn fragment(v: Varyings) -> @location(0) vec4f {
    var color:vec4f;
    @if(FLIPBOOK) {
        color = mix(textureSampleLevel(atlas,linear_sampler,v.uv,0.0),
                    textureSampleLevel(atlas,linear_sampler,v.next_uv,0.0),v.age);
    }
    @if(!FLIPBOOK && !EROSION) {
        color = textureSampleLevel(atlas,linear_sampler,v.uv,0.0);
    }
    @if(EROSION) {
        let controls = keys[1];
        let size = vec2i(textureDimensions(atlas));
        let cell = clamp(vec2i(v.uv*vec2f(size)),vec2i(0),size-1);
        let texel = textureLoad(atlas,cell,0);
        if texel.a == 0.0 { return vec4f(0.0); }
        let uv = (vec2f(cell)+0.5)/vec2f(size);
        let disk = uv*2.0-1.0;
        let facing = select(dot(normalize(v.normal),normalize(v.eye)),sqrt(max(0.0,1.0-dot(disk,disk))),controls.y>0.5);
        let tail = 2u+u32(keys[0].z)+u32(controls.w);
        color = ashfoxErode(texel,uv,v.age,controls.xyz,keys[tail],keys[tail+1u],facing);
    }
    @if(FLASH_DEPTH) {
        if color.a == 0.0 { return vec4f(0.0); }
        let zw = vec4f(view.view_from_clip[2].zw,view.view_from_clip[3].zw);
        let near_depth = -(zw.x+zw.z)/(zw.y+zw.w);
        var raw = prepass_depth(v.position,0u);
        @if(MULTISAMPLED) {
            for(var i=1u; i<textureNumSamples(depth_prepass_texture); i++) {
                raw = max(raw,prepass_depth(v.position,i));
            }
        }
        color.a *= ashfoxContact(raw,raw,zw,v.eye.z,near_depth);
    }
    color *= v.color;
    let h = v.hue;
    if h < 1.0 { color = vec4f(mix(color.rgb,color.brg,h),color.a); }
    else if h < 2.0 { color = vec4f(mix(color.brg,color.gbr,h-1.0),color.a); }
    else { color = vec4f(mix(color.gbr,color.rgb,h-2.0),color.a); }
    @if(DISTANCE_FOG) {
        var medium = fog;
        @if(BLEND_PREMULTIPLIED_ALPHA) { medium.base_color = vec4f(0.0, 0.0, 0.0, fog.base_color.a); }
        color = atmospheric_fog(medium, color, length(v.eye), vec3f(0.0));
    }
    let world = (view.world_from_view * vec4f(-v.eye, 1.0)).xyz;
    @if(BLEND_PREMULTIPLIED_ALPHA) { color = ashfox_air(color, world, 0.0); }
    @else { color = ashfox_air(color, world, 1.0); }
    @if(TONEMAP_IN_SHADER) { color = tone_mapping(color,view.color_grading); }
    // Bevy routes Add through its premultiplied pipeline. Blend takes straight RGBA.
    @if(BLEND_PREMULTIPLIED_ALPHA) { color = vec4f(color.rgb*color.a*v.copies,0.0); }
    return color;
}
