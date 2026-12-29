struct SurfaceEffects {
    cut: vec4<f32>,
    edge: vec4<f32>,
    flash: vec4<f32>,
    rim: vec4<f32>,
    motion: vec4<f32>,
    stroke: vec4<f32>,
}
@group(3) @binding(113) var<uniform> fx: SurfaceEffects;
@group(3) @binding(114) var<storage, read> regions: array<vec4<f32>>;

fn scroll_surface(uv: vec2<f32>) -> vec2<f32> {
    if all(fx.motion.xy == vec2(0.0)) { return uv; }
    for (var i=0u; i<arrayLength(&regions); i++) {
        let r = regions[i];
        if all(uv >= r.xy - 0.000001) && all(uv <= r.xy + r.zw + 0.000001) {
            return r.xy + fract((uv-r.xy)/r.zw + fx.motion.xy)*r.zw;
        }
    }
    return uv;
}

fn dissolve_edge(uv: vec2<f32>) -> f32 {
    if fx.cut.x <= 0.0 { return 0.0; }
    let size = vec2<f32>(textureDimensions(base_color_texture));
    let pixel = floor(uv*size);
    let color = textureLoad(base_color_texture,vec2<i32>(pixel),0);
    var cell = u32(pixel.x) + 65537u * u32(pixel.y);
    cell = (cell ^ (cell >> 16u)) * 2246822519u;
    cell = (cell ^ (cell >> 13u)) * 3266489917u;
    let noise = f32(cell >> 8u) / 16777216.0;
    let mask = select(noise,select(color.a,dot(color.rgb,vec3(0.2126,0.7152,0.0722)),fx.cut.z>1.5),fx.cut.z>0.5);
    if mask < fx.cut.x || fx.cut.x >= 1.0 { discard; }
    return select(0.0,1.0,mask-fx.cut.x<fx.cut.y);
}

fn shade_effect(color: vec4<f32>, albedo: vec3<f32>, normal: vec3<f32>, eye: vec3<f32>, edge: f32) -> vec4<f32> {
    var rgb = mix(color.rgb,fx.flash.rgb,fx.flash.w);
    if fx.rim.x > 0.0 {
        rgb += fx.rim.yzw * pow(max(0.0, 1.0 - abs(dot(normal, normalize(eye)))),fx.rim.x);
    }
    return vec4(rgb + fx.edge.rgb * edge + albedo * fx.cut.w, color.a);
}
