// Canonical Ashfox wet-film, Lekner-Dorf darkening, and macro puddle WGSL kernels for Bevy 0.20.1.
// Matches packages/library/sdk/three/adapters/v185/shaders/surfaceFilm.glsl and post.core.glsl.

const ASHFOX_WET_IOR: f32 = 1.333;
const ASHFOX_WET_F0: f32 = 0.0203732; // ((1.333 - 1.0) / (1.333 + 1.0))^2
const ASHFOX_WET_EXT_R: f32 = 0.066; // Lekner & Dorf (1988) air->water hemispherical reflectance
const ASHFOX_WET_INT_R: f32 = 0.474; // Lekner & Dorf (1988) water->air TIR reflectance
const ASHFOX_WET_FILM_ROUGHNESS: f32 = 0.16;

struct AshfoxWetParams {
    shore_grid: vec4<f32>,
    shore_origin: vec4<f32>,
    shore_bounds: vec4<f32>,
    surface_wetness: f32,
    rain_intensity: f32,
    puddle_coverage: f32,
    ripple_time: f32,
    env_horizon: vec3<f32>,
    daylight: f32,
    env_zenith: vec3<f32>,
    storm: f32,
    porosity: f32,
    wall_coating: f32,
    response: vec4<f32>,
    cloud_cover: f32,
    ripple_rate: f32,
}

@group(3) @binding(116) var shore_pages: texture_2d<f32>;

fn shore_read(i: u32) -> vec4<f32> {
    return textureLoad(shore_pages, vec2<i32>(i32(i % 2048u), i32(i / 2048u)), 0);
}

// Return a single column, never a filtered height between two bodies.
fn shore_column(block: vec2<f32>, grid: vec4<f32>) -> i32 {
    let mask = u32(grid.z) - 1u;
    for (var level = 0u; level < u32(grid.w); level++) {
        let cell = floor(block / f32(1u << level));
        let tile = floor(cell / grid.x);
        let key = vec2<u32>(vec2<i32>(tile));
        var at = ((key.x * 73856093u) ^ (key.y * 19349663u) ^ level) & mask;
        for (var probe = 0u; probe <= mask; probe++) {
            let entry = shore_read(at);
            if entry.w == 0.0 { break; }
            if all(entry.xyz == vec3<f32>(tile, f32(level))) {
                let local = vec2<u32>(cell - tile * grid.x);
                let index = local.x + local.y * u32(grid.x);
                return i32(shore_read(u32(entry.w) + index / 4u)[index % 4u]);
            }
            at = (at + 1u) & mask;
        }
    }
    return 0;
}

fn shore_contains(point: vec2<f32>, bounds: vec4<f32>) -> bool {
    return all(point >= bounds.xy) && all(point < bounds.zw);
}

fn ashfox_wet_band(point: vec3<f32>, wet: AshfoxWetParams, seconds: f32) -> f32 {
    let grid = wet.shore_grid;
    if grid.z == 0. || !shore_contains(point.xz, wet.shore_bounds) { return 0.; }
    let world = point + wet.shore_origin.xyz;
    let block = world.xz / grid.y;
    var column = shore_column(block, grid);
    var reach = 1.;
    if column == 0 {
        reach = 0.;
        let dirs = array<vec2<f32>,4>(vec2(-1.,0.), vec2(1.,0.), vec2(0.,-1.), vec2(0.,1.));
        for (var i = 0u; i < 4u; i++) {
            let w = dot(fract(block) - 0.5, dirs[i]) + 0.5;
            if w <= reach { continue; }
            let next = shore_column(block + dirs[i], grid);
            if next != 0 { column = next; reach = w; }
        }
        if column == 0 { return 0.; }
    }
    let mean = f32(column >> 4u) * grid.y * 0.5 - wet.shore_origin.y;
    let wave = shore_read(u32(grid.z) + u32((column & 15) - 1));
    let surface = ashfox_water_surface_at(point.xz, mean, reach, wave.xy, seconds * wave.z);
    let h = point.y - (surface.x + surface.y);
    return select(surface.z * (1. - smoothstep(0., 1.2, h)), 0., h < 0.);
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

// Only the ray hit moves. All three maps use the original footprint, including across a repeat.
fn ashfox_relief_uv(
    heights: texture_2d_array<f32>, samp: sampler, layer: u32, uv: vec2<f32>,
    dx: vec2<f32>, dy: vec2<f32>, eye: vec3<f32>, relief: vec4<f32>,
) -> vec2<f32> {
    let distance = length(eye);
    if relief.x <= 0.0 || relief.y < 1.0 || distance >= relief.w { return uv; }
    let fade = 1.0 - smoothstep(min(relief.z, relief.w - 0.001), relief.w, distance);
    let cosine = eye.z / max(distance, 0.001);
    let depth = relief.x * fade * smoothstep(0.10, 0.35, cosine);
    if depth <= 0.0 { return uv; }
    let travel = -clamp(eye.xy / max(eye.z, 0.001), vec2(-1.0), vec2(1.0)) * depth;
    let footprint = max(max(length(dx), length(dy)), 1.0 / f32(textureDimensions(heights, 0).x));
    let steps = min(relief.y, max(2.0, ceil(length(travel) / footprint)));
    let stride = 1.0 / steps;
    var gap = 1.0 - textureSampleGrad(heights, samp, uv, layer, dx, dy).a;
    for (var i = 1u; i <= u32(steps); i++) {
        let t = f32(i) * stride;
        let next = 1.0 - textureSampleGrad(heights, samp, uv + travel * t, layer, dx, dy).a - t;
        if next <= 0.0 {
            return uv + travel * (t + stride * next / max(gap - next, 0.00001));
        }
        gap = next;
    }
    return uv + travel;
}

fn ashfox_pool_mask(xz: vec2<f32>, basin: f32, up: f32, wet: AshfoxWetParams) -> f32 {
    let level = wet.surface_wetness * wet.puddle_coverage * (1.0 - 0.35 * wet.porosity);
    if level <= 0.0 || up <= 0.82 || basin <= 0.0 { return 0.0; }
    var patch_weight = 1.0;
    if wet.response.x > 0.0 {
        let p = xz / wet.response.x;
        let field = ashfox_wet_value_noise(p) * 0.7 + ashfox_wet_value_noise(p * 2.13 + vec2(7.3, 13.7)) * 0.3;
        patch_weight = smoothstep(wet.response.y - 0.1, wet.response.y + 0.1, field);
    }
    return smoothstep(0.82, 0.97, up) * patch_weight * smoothstep(0.0, 0.12, basin + level - 1.0);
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
    let ground_dim = mix(0.28, 1.0, ashfox_wet_smoothstep(-0.15, 0.15, world_refl_dir.y));
    return max(day_overcast, vec3<f32>(0.0)) * ground_dim;
}

fn ashfox_wet_pool_normal(world_xz: vec2<f32>, ripple_time: f32, rain_intensity: f32) -> vec3<f32> {
    let rain = clamp(rain_intensity, 0.0, 1.0);
    if (rain <= 0.002) {
        return vec3<f32>(0.0, 1.0, 0.0);
    }
    let cell = floor(world_xz * 0.9);
    let local = fract(world_xz * 0.9) - vec2<f32>(0.5);
    let phase = fract(ashfox_wet_hash21(cell) + ripple_time);
    let d = length(local);
    // The wavefront reaches 0.45. Fade only its tail before the next cell takes over.
    let edge = 1.0 - smoothstep(0.45, 0.5, d);
    let ring = edge * sin((d - phase * 0.45) * 42.0)
        * exp(-abs(d - phase * 0.45) * 14.0)
        * (1.0 - phase)
        * rain
        * 0.035;
    let dir = select(vec2<f32>(0.0), local / max(d, 0.0001), d > 0.0001);
    return normalize(vec3<f32>(-dir.x * ring, 1.0, -dir.y * ring));
}

// Kaplanyan–Hill: convolve GGX alpha squared with the normal footprint.
// Use Bevy's perceptual minimum before converting to alpha.
fn finalizeSurface(normal: vec3<f32>, roughness: f32) -> vec4<f32> {
    let n = normalize(normal);
    let dx = dpdx(n);
    let dy = dpdy(n);
    let kernel = min((dot(dx, dx) + dot(dy, dy)) / 6.0, 0.18);
    let r = clamp(roughness, 0.089, 1.0);
    let alpha = r * r;
    return vec4(n, sqrt(sqrt(min(1.0, alpha * alpha + kernel))));
}

struct AshfoxWetSurfaceResult {
    base_color: vec3<f32>,
    perceptual_roughness: f32,
    normal: vec3<f32>,
    pool_mask: f32,
    film_cov: f32,
}

// Single shared entry point for AshfoxWetExtension and PR #3672 terrain array extension hook.
fn ashfox_eval_wet_surface(
    base_color: vec3<f32>,
    dry_roughness: f32,
    metallic: f32,
    shading_normal: vec3<f32>,
    geom_normal: vec3<f32>,
    world_pos: vec3<f32>,
    basin: f32,
    wet: AshfoxWetParams,
    clock: f32,
) -> AshfoxWetSurfaceResult {
    var res = AshfoxWetSurfaceResult(
        base_color,
        dry_roughness,
        shading_normal,
        0.0,
        0.0,
    );
    let rain_wet = clamp(wet.surface_wetness, 0.0, 1.0);
    let contact = ashfox_wet_band(world_pos, wet, clock + wet.shore_origin.w);
    if (max(rain_wet, contact) <= 0.001 || metallic >= 0.5) {
        return res;
    }
    let up_facing = clamp(normalize(geom_normal).y, -1.0, 1.0);
    let absorb_wet = rain_wet * mix(wet.wall_coating, 1.0, max(up_facing, 0.0));
    let pool_mask = ashfox_pool_mask(world_pos.xz, basin, up_facing, wet);
    let film_cov = max(absorb_wet, pool_mask);
    let rain_color = ashfox_lekner_dorf_wet_albedo(base_color, film_cov * wet.response.z, wet.porosity);
    res.base_color = min(rain_color, base_color * (1. - 0.30 * contact));
    let film_r = mix(dry_roughness, min(dry_roughness, max(ASHFOX_WET_FILM_ROUGHNESS, wet.response.w)), absorb_wet);
    let contact_r = mix(dry_roughness, max(0.089, dry_roughness * 0.55), contact);
    res.perceptual_roughness = min(contact_r, mix(film_r, wet.response.w, pool_mask));
    var n = shading_normal;
    if (pool_mask > 0.001 && wet.ripple_rate > 0.0) {
        let pn = ashfox_wet_pool_normal(world_pos.xz, wet.ripple_time, wet.rain_intensity);
        n = mix(normalize(n), pn, pool_mask);
    }
    res.normal = n;
    res.pool_mask = pool_mask;
    res.film_cov = max(film_cov, contact);
    return res;
}
