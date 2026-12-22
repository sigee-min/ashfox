// Canonical Ashfox wet-film, Lekner-Dorf darkening, and macro puddle WGSL kernels for Bevy 0.20.1.
// Matches packages/library/sdk/three/adapters/v185/shaders/surfaceFilm.glsl and post.core.glsl.

const ASHFOX_WET_IOR: f32 = 1.333;
const ASHFOX_WET_F0: f32 = 0.0203732; // ((1.333 - 1.0) / (1.333 + 1.0))^2
const ASHFOX_WET_EXT_R: f32 = 0.066; // Lekner & Dorf (1988) air->water hemispherical reflectance
const ASHFOX_WET_INT_R: f32 = 0.474; // Lekner & Dorf (1988) water->air TIR reflectance
const ASHFOX_WET_FILM_ROUGHNESS: f32 = 0.16;
const ASHFOX_WET_POOL_ROUGHNESS: f32 = 0.04;

struct AshfoxWetParams {
    surface_wetness: f32,
    rain_intensity: f32,
    puddle_coverage: f32,
    ripple_time: f32,
    env_horizon: vec3<f32>,
    daylight: f32,
    env_zenith: vec3<f32>,
    storm: f32,
    porosity: f32,
    surf_affinity: f32,
    has_basin: f32,
    cloud_cover: f32,
}

fn ashfox_wet_smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0);
    return t * t * (3.0 - 2.0 * t);
}

fn ashfox_wet_hash21(p: vec2<f32>) -> f32 {
    var p3 = fract(p.xyx * 0.1031);
    p3 += dot(p3, p3.yzx + 33.33);
    return fract((p3.x + p3.y) * p3.z);
}

fn ashfox_wet_value_noise(p: vec2<f32>) -> f32 {
    let i = floor(p);
    let f = fract(p);
    let u = f * f * (3.0 - 2.0 * f);
    let a = ashfox_wet_hash21(i);
    let b = ashfox_wet_hash21(i + vec2<f32>(1.0, 0.0));
    let c = ashfox_wet_hash21(i + vec2<f32>(0.0, 1.0));
    let d = ashfox_wet_hash21(i + vec2<f32>(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn ashfox_wet_fresnel(cos_theta: f32) -> f32 {
    let m = 1.0 - clamp(cos_theta, 0.0, 1.0);
    let m2 = m * m;
    return ASHFOX_WET_F0 + (1.0 - ASHFOX_WET_F0) * m2 * m2 * m;
}

// Exact Lekner & Dorf (1988) diffuse reflectance under a thin water film (n = 1.333).
fn ashfox_lekner_dorf_wet_albedo(albedo: vec3<f32>, wet_amt: f32, porosity: f32) -> vec3<f32> {
    let por = clamp(porosity, 0.0, 1.0);
    let omp = 1.0 - por;
    let w = clamp(wet_amt * (1.0 - omp * omp * omp), 0.0, 1.0);
    if (w <= 0.001) {
        return albedo;
    }
    let safe_alb = clamp(albedo, vec3<f32>(0.0), vec3<f32>(1.0));
    let scale = (1.0 - ASHFOX_WET_EXT_R) * (1.0 - ASHFOX_WET_INT_R);
    let ld = safe_alb * scale / (vec3<f32>(1.0) - ASHFOX_WET_INT_R * safe_alb);
    return clamp(mix(safe_alb, min(ld, safe_alb), w), vec3<f32>(0.0), vec3<f32>(1.0));
}

fn ashfox_wet_film_coverage(absorb_wet: f32, pool_mask: f32, surf_affinity: f32, has_basin: f32) -> f32 {
    let elig = select(1.0, ashfox_wet_smoothstep(0.28, 0.58, clamp(surf_affinity, 0.0, 1.0)), has_basin > 0.5);
    return clamp(max(clamp(absorb_wet, 0.0, 1.0) * elig, clamp(pool_mask, 0.0, 1.0)), 0.0, 1.0);
}

fn ashfox_macro_pool_mask(
    world_xz: vec2<f32>,
    has_basin: f32,
    affinity: f32,
    porosity: f32,
    rain_wet: f32,
    puddle_coverage: f32,
    up_facing: f32,
    surf_height: f32,
) -> f32 {
    if (has_basin < 0.5 || rain_wet <= 0.001 || puddle_coverage <= 0.001) {
        return 0.0;
    }
    let aff_gate = ashfox_wet_smoothstep(0.35, 0.65, clamp(affinity, 0.0, 1.0));
    if (aff_gate <= 0.001) {
        return 0.0;
    }
    let up = ashfox_wet_smoothstep(0.84, 0.96, up_facing);
    if (up <= 0.001) {
        return 0.0;
    }
    let p = world_xz * 0.22;
    let basin = ashfox_wet_value_noise(p) * 0.56
        + ashfox_wet_value_noise(p * 2.13 + vec2<f32>(7.3, 13.7)) * 0.29
        + ashfox_wet_value_noise(p * 4.71 + vec2<f32>(19.1, 3.9)) * 0.15;
    let drain = 1.0 - 0.30 * clamp(porosity, 0.0, 1.0);
    let drive = clamp(rain_wet * puddle_coverage * aff_gate * drain, 0.0, 1.0);
    let edge = basin - clamp(surf_height, 0.0, 1.0) * 0.10;
    let thr = mix(0.76, 0.44, drive);
    return up * clamp(rain_wet, 0.0, 1.0) * ashfox_wet_smoothstep(thr - 0.06, thr + 0.06, edge);
}

// Single sky-miss radiance matching post.core.glsl ashfoxPostStormEnvRadiance (and #3508 night sky).
fn ashfox_wet_storm_env_radiance(
    world_refl_dir: vec3<f32>,
    horizon_rgb: vec3<f32>,
    zenith_rgb: vec3<f32>,
    storm: f32,
    cloud_cover: f32,
    daylight: f32,
    roughness: f32,
) -> vec3<f32> {
    let s = clamp(storm, 0.0, 1.0);
    let cov = clamp(cloud_cover, 0.0, 1.0);
    let day = clamp(daylight, 0.0, 1.0);
    let h = clamp(world_refl_dir.y, 0.0, 1.0);
    let blur = mix(1.0, 0.5, clamp(roughness, 0.0, 1.0));
    let base_sky = mix(horizon_rgb, zenith_rgb, pow(max(h, 0.0), 0.75 * blur));
    let sky_lum = dot(base_sky, vec3<f32>(0.2126, 0.7152, 0.0722));
    let desat = mix(base_sky, vec3<f32>(sky_lum), s * 0.85);
    let day_overcast = mix(desat, vec3<f32>(sky_lum * mix(0.88, 0.62, cov)), s * 0.45);
    let night_storm = s * (1.0 - day);
    let h_glow = ashfox_wet_smoothstep(0.0, 0.45, h);
    let storm_glow = vec3<f32>(
        mix(0.0008, 0.0018, h_glow),
        mix(0.0012, 0.0026, h_glow),
        mix(0.0024, 0.0048, h_glow),
    );
    let live_sky = mix(day_overcast, max(day_overcast, storm_glow), night_storm * 0.9);
    let ground_dim = mix(0.28, 1.0, ashfox_wet_smoothstep(-0.15, 0.15, world_refl_dir.y));
    return max(live_sky, vec3<f32>(0.0)) * ground_dim;
}

fn ashfox_wet_pool_normal(world_xz: vec2<f32>, ripple_time: f32, rain_intensity: f32) -> vec3<f32> {
    let rain = clamp(rain_intensity, 0.0, 1.0);
    if (rain <= 0.002) {
        return vec3<f32>(0.0, 1.0, 0.0);
    }
    let cell = floor(world_xz * 0.9);
    let local = fract(world_xz * 0.9) - vec2<f32>(0.5);
    let phase = fract(ashfox_wet_hash21(cell) + ripple_time * 0.85);
    let d = length(local);
    let ring = sin((d - phase * 0.45) * 42.0)
        * exp(-abs(d - phase * 0.45) * 14.0)
        * (1.0 - phase)
        * rain
        * 0.035;
    let dir = select(vec2<f32>(0.0), local / max(d, 0.0001), d > 0.0001);
    return normalize(vec3<f32>(-dir.x * ring, 1.0, -dir.y * ring));
}

struct AshfoxWetSurfaceResult {
    base_color: vec3<f32>,
    perceptual_roughness: f32,
    clearcoat: f32,
    clearcoat_roughness: f32,
    normal: vec3<f32>,
    pool_mask: f32,
    film_cov: f32,
}

// Single shared entry point for AshfoxWetExtension and PR #3672 terrain array extension hook.
fn ashfox_eval_wet_surface(
    base_color: vec3<f32>,
    dry_roughness: f32,
    metallic: f32,
    clearcoat: f32,
    clearcoat_roughness: f32,
    shading_normal: vec3<f32>,
    geom_normal: vec3<f32>,
    world_pos: vec3<f32>,
    surf_height: f32,
    wet: AshfoxWetParams,
) -> AshfoxWetSurfaceResult {
    var res = AshfoxWetSurfaceResult(
        base_color,
        dry_roughness,
        clearcoat,
        clearcoat_roughness,
        shading_normal,
        0.0,
        0.0,
    );
    let rain_wet = clamp(wet.surface_wetness, 0.0, 1.0);
    if (rain_wet <= 0.001 || metallic >= 0.5) {
        return res;
    }
    let up_facing = clamp(normalize(geom_normal).y, -1.0, 1.0);
    let absorb_wet = rain_wet * mix(0.48, 1.0, max(up_facing, 0.0));
    let pool_mask = ashfox_macro_pool_mask(
        world_pos.xz,
        wet.has_basin,
        wet.surf_affinity,
        wet.porosity,
        rain_wet,
        wet.puddle_coverage,
        up_facing,
        surf_height,
    );
    let wet_amt = clamp(max(absorb_wet, pool_mask), 0.0, 1.0);
    let film_cov = ashfox_wet_film_coverage(absorb_wet, pool_mask, wet.surf_affinity, wet.has_basin);
    res.base_color = ashfox_lekner_dorf_wet_albedo(base_color, wet_amt, max(wet.porosity, pool_mask));
    let film_r = mix(ASHFOX_WET_FILM_ROUGHNESS, ASHFOX_WET_POOL_ROUGHNESS, pool_mask);
    res.perceptual_roughness = clamp(min(dry_roughness, mix(dry_roughness, film_r, film_cov)), 0.0, 1.0);
    res.clearcoat = max(clearcoat, film_cov);
    res.clearcoat_roughness = mix(clearcoat_roughness, film_r, film_cov);
    let flat_amt = film_cov * 0.78 * ashfox_wet_smoothstep(0.6, 0.92, up_facing);
    var n = normalize(mix(shading_normal, normalize(geom_normal), flat_amt));
    if (pool_mask > 0.001) {
        let pn = ashfox_wet_pool_normal(world_pos.xz, wet.ripple_time, wet.rain_intensity);
        n = normalize(mix(n, pn, pool_mask));
    }
    res.normal = n;
    res.pool_mask = pool_mask;
    res.film_cov = film_cov;
    return res;
}
