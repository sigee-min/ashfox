// Canonical Ashfox physical water WGSL kernels for Bevy 0.20.1.
// Matches packages/library/sdk/shader-core/waterOptics.core.glsl and worldWater.frag.glsl.

const ASHFOX_WATER_IOR: f32 = 1.333;
const ASHFOX_WATER_F0: f32 = 0.0203732; // ((1.333 - 1.0) / (1.333 + 1.0))^2

struct AshfoxWaterOptics {
    extinction_rgb: vec3<f32>,
    roughness: f32,
    shore_extinction_rgb: vec3<f32>,
    ripple_slope: f32,
    scatter_albedo: vec3<f32>,
    flow_speed_mps: f32,
    foam_color: vec3<f32>,
    wave_clock: f32,
    min_surface_alpha: f32,
    toksvig_dist_meters: f32,
    toksvig_roughness_gain: f32,
    refraction_strength: f32,
    caustic_strength: f32,
    foam_style: f32,
    foam_strength: f32,
    foam_band_width_m: f32,
    foam_persistence_s: f32,
    wave_length_m: f32,
    wave_amplitude_m: f32,
    wave_steepness: f32,
    clarity: f32,
    god_ray_strength: f32,
    underwater_clarity: f32,
}

struct AshfoxWaterParams {
    bodies: array<AshfoxWaterOptics, 8>,
    body_index: u32,
    time:f32,
    ripple_phase:f32,
    ripple_rate:f32,
    daylight: f32,
    rain_intensity: f32,
    sun_dir: vec3<f32>,
    _pad0: f32,
    sun_color: vec3<f32>,
    _pad1: f32,
    sky_color: vec3<f32>,
    _pad2: f32,
    horizon_color: vec3<f32>,
    _pad3: f32,
}

fn ashfox_water_hash21(p: vec2<f32>) -> f32 {
    var p3 = fract(p.xyx * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

fn ashfox_water_smooth_grad(p: vec2<f32>) -> vec2<f32> {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
    let du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
    let a = ashfox_water_hash21(i);
    let b = ashfox_water_hash21(i + vec2<f32>(1.0, 0.0));
    let c = ashfox_water_hash21(i + vec2<f32>(0.0, 1.0));
    let d = ashfox_water_hash21(i + vec2<f32>(1.0, 1.0));
    return du * vec2<f32>(mix(b - a, d - c, u.y), mix(c - a, d - b, u.x));
}

fn ashfox_water_smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
}

// Isotropic decorrelated multi-scale world-space ripple normal (zero stripes, zero chop floors).
fn ashfox_eval_world_ripple_normal(
    world_p: vec2<f32>,
    flow: vec2<f32>,
    t: f32,
    slope_amp: f32,
    footprint: f32,
) -> vec4<f32> {
    if (slope_amp <= 0.0001) {
        return vec4<f32>(0.0, 1.0, 0.0, 0.0);
    }
    let adv = flow * t;
    let freqs = array<f32, 4>(0.42, 0.89, 1.79, 3.67);
    let weights = array<f32, 4>(0.22, 0.30, 0.28, 0.20);
    let cs = array<vec2<f32>, 4>(
        vec2<f32>(0.9523, 0.3051),
        vec2<f32>(0.1502, 0.9886),
        vec2<f32>(-0.8906, 0.4547),
        vec2<f32>(-0.7330, -0.6803),
    );
    let drifts = array<vec2<f32>, 4>(
        vec2<f32>(0.38, 0.14),
        vec2<f32>(-0.29, 0.44),
        vec2<f32>(0.52, -0.37),
        vec2<f32>(-0.61, -0.49),
    );
    let offsets = array<vec2<f32>, 4>(
        vec2<f32>(0.0, 0.0),
        vec2<f32>(13.7, 7.3),
        vec2<f32>(-21.4, 19.1),
        vec2<f32>(31.2, -14.8),
    );
    var grad = vec2<f32>(0.0);
    var wave_var = 0.0;
    for (var i = 0; i < 4; i = i + 1) {
        let f = freqs[i];
        let w = weights[i];
        let fade = 1.0 - ashfox_water_smoothstep(0.18, 0.72, footprint * f);
        let d = cs[i];
        let rot = mat2x2<f32>(d.x, d.y, -d.y, d.x);
        let q = rot * (world_p - adv) * f + drifts[i] * (t * (0.28 + 0.14 * f)) + offsets[i];
        if (fade > 0.001) {
            let g = ashfox_water_smooth_grad(q) * rot;
            grad += g * (w * fade);
        }
        let unresolved = 1.0 - fade;
        wave_var += unresolved * (w * slope_amp) * (w * slope_amp) * 0.12;
    }
    let s = -grad * slope_amp;
    return vec4<f32>(normalize(vec3<f32>(s.x, 1.0, s.y)), wave_var);
}

fn ashfox_water_fresnel(cos_theta: f32) -> f32 {
    let m = 1.0 - clamp(cos_theta, 0.0, 1.0);
    let m2 = m * m;
    return ASHFOX_WATER_F0 + (1.0 - ASHFOX_WATER_F0) * m2 * m2 * m;
}

fn ashfox_water_transmittance(extinction_rgb: vec3<f32>, view_path_m: f32, sun_path_m: f32) -> vec3<f32> {
    let ext = max(extinction_rgb, vec3<f32>(0.0));
    return exp(-ext * (max(view_path_m, 0.0) + max(sun_path_m, 0.0)));
}

fn ashfox_water_body(
    bed_linear: vec3<f32>,
    scatter_albedo: vec3<f32>,
    sun_irrad: vec3<f32>,
    sky_irrad: vec3<f32>,
    transmit: vec3<f32>,
) -> vec3<f32> {
    let in_scatter = max(scatter_albedo, vec3<f32>(0.0))
        * (max(sky_irrad, vec3<f32>(0.0)) + max(sun_irrad, vec3<f32>(0.0)));
    return bed_linear * transmit + in_scatter * (vec3<f32>(1.0) - transmit);
}

fn ashfox_water_composite(
    body: vec3<f32>,
    reflection: vec3<f32>,
    cos_theta: f32,
) -> vec3<f32> {
    return mix(body, reflection, clamp(ashfox_water_fresnel(cos_theta), 0.0, 1.0));
}
