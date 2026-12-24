// Canonical Ashfox physical sky background + 40 m clear-air height-dependent aerial fog
// + single AgX display transform. Concatenated with `agx.wgsl` and `atmosphere.wgsl`.

struct AshfoxView {
    clip_from_world: mat4x4<f32>,
    unjittered_clip_from_world: mat4x4<f32>,
    world_from_clip: mat4x4<f32>,
    world_from_view: mat4x4<f32>,
    view_from_world: mat4x4<f32>,
    clip_from_view: mat4x4<f32>,
    view_from_clip: mat4x4<f32>,
    world_position: vec3<f32>,
    exposure: f32,
}

struct AshfoxAerialAgxSettings {
    // xyz = fog linear RGB, w = enabled (1.0 or 0.0)
    fog_color: vec4<f32>,
    // x = density (m^-1), y = height_falloff (m^-1), z = mist_altitude (m), w = mist_density (m^-1)
    fog_params: vec4<f32>,
    // x = ref_y (m), y = clear_air_m (40.0), z = exposure_mul (1.0), w = has_depth (1.0 or 0.0)
    view_params: vec4<f32>,
    // xyz = sun direction toward sky, w = mie_halo
    sky_sun_dir: vec4<f32>,
    // xyz = sun linear color (sky-scaled), w = alpenglow
    sky_sun_color: vec4<f32>,
    // xyz = zenith tint linear, w = rain_haze
    sky_zenith: vec4<f32>,
    // xyz = horizon tint linear, w = cloud_coverage
    sky_horizon: vec4<f32>,
    // xyz = haze linear, w = cloud_density
    sky_haze: vec4<f32>,
    // xyz = ground bounce linear, w = cloud_contrast
    sky_ground: vec4<f32>,
    // x = cloud_altitude (m), y = sky_enabled (1.0 or 0.0), z = daylight, w = reserved
    sky_extra: vec4<f32>,
    // x = saturation, y = shadow_fade, z = highlight_fade, w = contrast
    grade_params: vec4<f32>,
}

struct FullscreenVertexOutput {
    @builtin(position) position: vec4<f32>,
    @location(0) uv: vec2<f32>,
}

@group(0) @binding(0) var screen_texture: texture_2d<f32>;
@group(0) @binding(1) var screen_sampler: sampler;
@group(0) @binding(2) var<uniform> settings: AshfoxAerialAgxSettings;
@if(MULTISAMPLED)
@group(0) @binding(3) var depth_texture: texture_depth_multisampled_2d;
@else
@group(0) @binding(3) var depth_texture: texture_depth_2d;
@group(0) @binding(4) var<uniform> view: AshfoxView;

// Closed-form exponential height-fog optical depth matching `shader-core/aerial.core.glsl`.
fn ashfox_height_fog_optical_depth(
    dist: f32,
    cam_y: f32,
    world_y: f32,
    ref_y: f32,
    density: f32,
    height_falloff: f32,
) -> f32 {
    let d = max(dist, 0.0);
    let rho = max(density, 0.0);
    if d <= 0.0 || rho <= 0.0 {
        return 0.0;
    }
    let lo = min(cam_y, world_y) - ref_y;
    let hi = max(cam_y, world_y) - ref_y;
    if hi <= 0.0 {
        return rho * d;
    }
    let k = max(height_falloff, 0.0);
    let below = select(0.0, -lo / (hi - lo), lo < 0.0);
    let h0 = max(lo, 0.0);
    let x = k * (hi - h0);
    let h_term = select(1.0 - 0.5 * x + x * x * 0.1666667, (1.0 - exp(-x)) / x, x > 0.001);
    return rho * d * (below + (1.0 - below) * exp(-k * h0) * h_term);
}

fn ashfox_eval_aerial_fog_alpha(
    dist: f32,
    cam_y: f32,
    world_y: f32,
    ref_y: f32,
    density: f32,
    height_falloff: f32,
    mist_altitude: f32,
    mist_density: f32,
    clear_air_m: f32,
) -> f32 {
    if dist <= clear_air_m {
        return 0.0;
    }
    let y0 = mix(cam_y, world_y, clear_air_m / dist);
    let seg_dist = dist - clear_air_m;
    var od = ashfox_height_fog_optical_depth(seg_dist, y0, world_y, ref_y, density, height_falloff);
    od += ashfox_height_fog_optical_depth(
        seg_dist,
        y0,
        world_y,
        mist_altitude,
        mist_density,
        max(height_falloff * 3.0, 0.04),
    );
    if od <= 0.0 {
        return 0.0;
    }
    return min(clamp(1.0 - exp(-od), 0.0, 1.0), 0.96);
}

fn ashfox_ray_dir_from_uv(uv: vec2<f32>) -> vec3<f32> {
    let ndc = vec4<f32>(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.5, 1.0);
    let world_h = view.world_from_clip * ndc;
    if abs(world_h.w) <= 1e-6 {
        return vec3<f32>(0.0, 0.0, -1.0);
    }
    return normalize(world_h.xyz / world_h.w - view.world_position);
}

@fragment
fn fragment(in: FullscreenVertexOutput) -> @location(0) vec4<f32> {
    let hdr = textureSample(screen_texture, screen_sampler, in.uv);
    var lit = max(hdr.rgb, vec3<f32>(0.0));
    let has_depth = settings.view_params.w > 0.5;
    let has_sky = settings.sky_extra.y > 0.5;
    if has_depth {
        let px = vec2<i32>(in.position.xy);
        let depth = textureLoad(depth_texture, px, 0);
        let ray_dir = ashfox_ray_dir_from_uv(in.uv);
        // Bevy uses infinite reverse-Z: depth <= 0.0 is sky/far background.
        if depth <= 0.0 {
            if has_sky {
                lit = ashfox_eval_sky_background(
                    view.world_position,
                    ray_dir,
                    settings.sky_sun_dir.xyz,
                    settings.sky_sun_color.xyz,
                    settings.sky_zenith.xyz,
                    settings.sky_horizon.xyz,
                    settings.sky_haze.xyz,
                    settings.sky_ground.xyz,
                    settings.sky_sun_dir.w,
                    settings.sky_sun_color.w,
                    settings.sky_zenith.w,
                    settings.sky_horizon.w,
                    settings.sky_haze.w,
                    settings.sky_ground.w,
                    settings.sky_extra.x,
                    settings.fog_params.x,
                    settings.fog_params.y,
                    settings.view_params.x,
                    settings.sky_extra.w,
                );
            }
        } else if settings.fog_color.w > 0.5 {
            let ndc = vec4<f32>(in.uv.x * 2.0 - 1.0, 1.0 - in.uv.y * 2.0, depth, 1.0);
            let world_h = view.world_from_clip * ndc;
            if abs(world_h.w) > 1e-6 {
                let world_pos = world_h.xyz / world_h.w;
                let dist = length(world_pos - view.world_position);
                let alpha = ashfox_eval_aerial_fog_alpha(
                    dist,
                    view.world_position.y,
                    world_pos.y,
                    settings.view_params.x,
                    settings.fog_params.x,
                    settings.fog_params.y,
                    settings.fog_params.z,
                    settings.fog_params.w,
                    settings.view_params.y,
                );
                if alpha > 0.0 {
                    var scatter = settings.fog_color.rgb;
                    if has_sky {
                        let horiz_dir = normalize(vec3<f32>(ray_dir.x, max(ray_dir.y, 0.02), ray_dir.z));
                        scatter = ashfoxEvalPhysicalSky(
                            horiz_dir,
                            settings.sky_sun_dir.xyz,
                            settings.sky_sun_color.xyz,
                            settings.sky_zenith.xyz,
                            settings.sky_horizon.xyz,
                            settings.sky_sun_dir.w,
                            settings.sky_sun_color.w,
                            8,
                            3,
                        );
                        let storm = clamp(settings.sky_zenith.w, 0.0, 1.0);
                        if storm > 0.001 {
                            let luma = dot(scatter, vec3<f32>(0.2126, 0.7152, 0.0722));
                            scatter = mix(scatter, vec3<f32>(luma), storm * 0.78);
                        }
                    }
                    lit = mix(lit, scatter, alpha);
                }
            }
        }
    }
    // Bevy PBR already applies `view.exposure`; sky and fog scatter are already in the same linear scale.
    let out_lin = ashfox_agx_linear(lit, settings.view_params.z);
    let graded = clamp(
        ashfoxFilmGrade(
            out_lin,
            settings.grade_params.x,
            settings.grade_params.y,
            settings.grade_params.z,
            settings.grade_params.w,
        ),
        vec3<f32>(0.0),
        vec3<f32>(1.0),
    );
    return vec4<f32>(graded, hdr.a);
}
