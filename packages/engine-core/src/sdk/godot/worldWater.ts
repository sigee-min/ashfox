import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
  formatShaderFloat,
} from '../../settings';

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const f = formatShaderFloat;
const FOAM_RGB = T.foamColor.map(f).join(', ');
const UW_TINT_RGB = T.underwaterTint.map(f).join(', ');
const UW_EXT_RGB = T.underwaterExtinction.map(f).join(', ');

/**
 * Godot 4 spatial shader (`ashfox_world_water.gdshader`) implementing parity with Three.js & Unity:
 * planar mirror reflection (`reflection_tex`), shallow Beer-Lambert riverbed optics, underwater Snell's window
 * & god rays, distant Toksvig roughness filtering, and Rayleigh aerial horizon blend.
 */
export const GD_WORLD_WATER_SHADER = `shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, specular_schlick_ggx;

uniform sampler2D ripple_map : hint_normal, repeat_enable;
uniform sampler2D reflection_tex : source_color, filter_linear;
uniform sampler2D depth_texture : hint_depth_texture, filter_linear_mipmap;
uniform float has_planar_refl = 0.0;
uniform mat4 refl_vp = mat4(1.0);
uniform float water_plane_y = 0.0;
uniform float underwater_factor : hint_range(0.0, 1.0) = 0.0;
uniform float flow_speed : hint_range(0.0, 10.0) = ${DEFAULT_ASHFOX_SETTINGS.water.flowSpeed.toFixed(2)};
uniform float clarity : hint_range(0.0, 1.0) = ${DEFAULT_ASHFOX_SETTINGS.water.clarity.toFixed(2)};
uniform float wave_height : hint_range(0.0, 3.0) = ${DEFAULT_ASHFOX_SETTINGS.water.waveHeight.toFixed(2)};
uniform float refraction : hint_range(0.0, 2.0) = ${DEFAULT_ASHFOX_SETTINGS.water.refraction.toFixed(2)};
uniform float foam_strength : hint_range(0.0, 2.0) = ${DEFAULT_ASHFOX_SETTINGS.water.foamStrength.toFixed(2)};
uniform float caustics_strength : hint_range(0.0, 2.0) = ${DEFAULT_ASHFOX_SETTINGS.water.causticsStrength.toFixed(2)};
uniform float god_ray_strength : hint_range(0.0, 2.0) = ${DEFAULT_ASHFOX_SETTINGS.water.godRayStrength.toFixed(2)};
uniform float underwater_clarity : hint_range(0.0, 1.0) = ${DEFAULT_ASHFOX_SETTINGS.water.underwaterClarity.toFixed(2)};
uniform float water_time = 0.0;
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform vec3 sky_color : source_color = vec3(0.36, 0.58, 0.83);
uniform vec3 horizon_color : source_color = vec3(0.78, 0.87, 0.96);
uniform vec3 fog_color : source_color = vec3(0.81, 0.89, 0.97);
uniform float fog_density = 0.0012;

varying vec3 v_world_pos;
varying vec3 v_world_norm;
varying vec4 v_refl_clip;

float hash21(vec2 p) {
\tp = fract(p * vec2(123.34, 456.21));
\tp += dot(p, p + 45.32);
\treturn fract(p.x * p.y);
}

float value_noise(vec2 p) {
\tvec2 i = floor(p);
\tvec2 f = fract(p);
\tvec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
\tfloat a = hash21(i);
\tfloat b = hash21(i + vec2(1.0, 0.0));
\tfloat c = hash21(i + vec2(0.0, 1.0));
\tfloat d = hash21(i + vec2(1.0, 1.0));
\treturn mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float wave_height_fn(vec2 p) {
\tvec2 p_macro = p * 0.55;
\tvec2 warp = vec2(value_noise(p_macro * 0.72), value_noise(p_macro * 0.72 + vec2(7.3, 13.1))) * 0.85;
\tvec2 rm = mat2(vec2(0.8, -0.6), vec2(0.6, 0.8)) * (p_macro + warp);
\tfloat macro = value_noise(rm * 1.45) * 0.62 + value_noise(p_macro * 1.15 - warp * 0.5) * 0.38;
\tvec2 p_cap = p * 2.25 + warp * 0.65;
\tvec2 rc = mat2(vec2(0.68, 0.73), vec2(-0.73, 0.68)) * p_cap;
\tfloat cap = value_noise(rc * 2.3) * 0.34 + value_noise(p_cap * 3.9 + vec2(3.1, -5.7)) * 0.18;
\treturn macro + cap;
}

vec2 proc_wave_grad(vec2 p) {
\tfloat eps = 0.07;
\tfloat h0 = wave_height_fn(p);
\tfloat hx = wave_height_fn(p + vec2(eps, 0.0));
\tfloat hz = wave_height_fn(p + vec2(0.0, eps));
\treturn vec2(h0 - hx, h0 - hz) / eps;
}

void vertex() {
\tvec3 wp = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
\tvec3 wn = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
\tfloat is_top = smoothstep(0.45, 0.85, abs(wn.y));
\tfloat t = water_time * max(flow_speed, 0.0);
\tfloat w1 = sin(wp.x * 1.9 + wp.z * 1.1 - t * 2.3 + cos(wp.z * 1.6 - wp.x * 0.8));
\tfloat w2 = cos(wp.z * 2.5 - wp.x * 1.4 - t * 1.6);
\tVERTEX.y += (w1 * 0.6 + w2 * 0.4) * 0.026 * max(wave_height, 0.0) * is_top;
\tv_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
\tv_world_norm = wn;
\tv_refl_clip = refl_vp * vec4(v_world_pos, 1.0);
}

float caustic_pattern(vec2 p, float t) {
\tvec2 q = mat2(vec2(0.8, 0.6), vec2(-0.6, 0.8)) * p;
\tfloat n1 = value_noise(q * 2.6 + vec2(t * 0.55, -t * 0.42));
\tfloat n2 = value_noise(p * 3.1 - vec2(t * 0.48, t * 0.61) + n1 * 0.9);
\treturn pow(1.0 - clamp(abs(n1 - n2) * 2.4, 0.0, 1.0), 3.0);
}

void sample_flow_normals(vec2 uv_coord, vec2 world_xz, vec2 flow_vec, float t, out vec3 out_surf_n, out vec3 out_sparkle_n) {
\tfloat speed = length(flow_vec);
\tfloat flow_mix = smoothstep(0.02, 0.25, speed);
\tvec2 flow_dir = speed > 0.02 ? flow_vec / speed : normalize(vec2(0.83, -0.56));
\tvec2 flow_perp = vec2(-flow_dir.y, flow_dir.x);
\tvec2 adv_vec = mix(flow_dir * 0.24, flow_vec, flow_mix);
\tfloat p0 = fract(t * ${f(T.flowPhaseRate)});
\tfloat p1 = fract(p0 + 0.5);
\tfloat blend = abs(2.0 * p0 - 1.0);
\tvec2 uv_a = uv_coord - adv_vec * (p0 * 0.85);
\tvec2 uv_b = uv_coord - adv_vec * (p1 * 0.85) + vec2(0.37, 0.61);
\tvec3 n_a = texture(ripple_map, uv_a).xyz * 2.0 - 1.0;
\tvec3 n_b = texture(ripple_map, uv_b).xyz * 2.0 - 1.0;
\tvec3 tn = normalize(mix(n_a, n_b, blend));

\tfloat along = dot(world_xz, flow_dir);
\tfloat across = dot(world_xz, flow_perp);
\tfloat kx = mix(1.0, ${f(T.flowAlongFreq)}, flow_mix);
\tfloat ky = mix(1.0, ${f(T.flowAcrossFreq)}, flow_mix);
\tfloat stride = mix(2.4, ${f(T.flowStrideMeters)}, flow_mix);
\tvec2 f_a = vec2((along - p0 * stride) * kx, across * ky);
\tvec2 f_b = vec2((along - p1 * stride) * kx + 5.3, across * ky - 3.7);
\tvec2 g_flow = mix(proc_wave_grad(f_a), proc_wave_grad(f_b), blend);
\tvec2 proc_grad = flow_dir * (g_flow.x * kx) + flow_perp * (g_flow.y * ky);
\tfloat cap_boost = 1.0 + min(speed, 2.5) * 0.18;
\tout_surf_n = normalize(vec3(tn.x * 0.48 + proc_grad.x * 0.16 * cap_boost, 1.0, tn.y * 0.48 + proc_grad.y * 0.16 * cap_boost));
\tout_sparkle_n = normalize(vec3(tn.x * 0.85 + proc_grad.x * 0.30 * cap_boost, 1.0, tn.y * 0.85 + proc_grad.y * 0.30 * cap_boost));
}

vec3 sample_sky_fallback(vec3 refl_dir, vec3 l_dir) {
\tfloat up = clamp(refl_dir.y, 0.0, 1.0);
\tvec3 sky_band = mix(horizon_color, sky_color, pow(up, 0.52));
\tvec3 zenith_band = mix(sky_band, sky_color * 0.72, smoothstep(0.42, 0.95, up));
\tvec3 horizon_band = mix(zenith_band, horizon_color * 1.05, exp(-up * 16.0) * 0.44);
\tvec3 refl_col = mix(horizon_band, horizon_color * 0.44, smoothstep(0.0, -0.28, refl_dir.y));
\tfloat r_dot_l = max(dot(refl_dir, l_dir), 0.0);
\trefl_col += sun_color * (pow(r_dot_l, 12.0) * 0.25 + pow(r_dot_l, 72.0) * 0.55);
\treturn refl_col;
}

void fragment() {
\tfloat t = water_time * max(flow_speed, 0.0);
\tvec2 world_xz = v_world_pos.xz;
\tvec3 surf_n = normalize(v_world_norm);
\tfloat is_vert = 1.0 - abs(surf_n.y);
\tfloat across = abs(surf_n.x) > abs(surf_n.z) ? v_world_pos.z : v_world_pos.x;
\tvec2 fall_uv = vec2(across * 1.5, v_world_pos.y * 0.6 - t * 2.8);
\tvec2 active_uv = mix(UV, fall_uv, is_vert);
\tvec3 view_vec = CAMERA_POSITION_WORLD - v_world_pos;
\tfloat dist = length(view_vec);
\tvec3 view_dir = view_vec / max(dist, 0.0001);
\tvec3 l_dir = normalize(sun_dir);

\tfloat dist_norm_fade = 1.0 / (1.0 + pow(dist / ${f(T.toksvigDistMeters)}, 1.35));
\tvec3 ripple_n;
\tvec3 sparkle_ripple_n;
\tsample_flow_normals(active_uv, world_xz, mix(UV2, vec2(0.0, -2.2), is_vert), t, ripple_n, sparkle_ripple_n);
\tripple_n = normalize(mix(vec3(0.0, 1.0, 0.0), ripple_n, dist_norm_fade));
\tsparkle_ripple_n = normalize(mix(vec3(0.0, 1.0, 0.0), sparkle_ripple_n, dist_norm_fade * dist_norm_fade));

\tfloat refr_gain = mix(0.5, 1.45, clamp(refraction, 0.0, 2.0) * 0.5);
\tvec3 refr_ripple_n = vec3(ripple_n.x * refr_gain, ripple_n.y, ripple_n.z * refr_gain);
\tvec3 slope_n = normalize(vec3(refr_ripple_n.x + surf_n.x * 0.72, max(surf_n.y, 0.25), refr_ripple_n.z + surf_n.z * 0.72));
\tvec3 slope_sparkle_n = normalize(vec3(sparkle_ripple_n.x + surf_n.x * 0.72, max(surf_n.y, 0.25), sparkle_ripple_n.z + surf_n.z * 0.72));
\tfloat vert_blend = clamp(is_vert * 0.22, 0.0, 0.22);
\tvec3 n_world = normalize(mix(slope_n, surf_n, vert_blend));
\tvec3 n_sparkle = normalize(mix(slope_sparkle_n, surf_n, vert_blend));

\tfloat raw_d = texture(depth_texture, SCREEN_UV).x;
\tvec3 ndc = vec3(SCREEN_UV * 2.0 - 1.0, raw_d);
\tvec4 view_pos = INV_PROJECTION_MATRIX * vec4(ndc, 1.0);
\tview_pos.xyz /= max(view_pos.w, 0.0001);
\tfloat depth = clamp(VERTEX.z - view_pos.z, 0.0, 32.0);

\tfloat uw_clarity = clamp(underwater_clarity, 0.0, 1.0);
\tvec3 absorption = exp(-depth * mix(1.35, 0.58, uw_clarity) * vec3(0.62, 0.18, 0.075));
\tvec3 shallow_col = mix(vec3(0.015, 0.155, 0.15), vec3(0.038, 0.26, 0.21), clamp(1.0 - depth * 0.55, 0.0, 1.0));
\tvec3 deep_col = vec3(0.003, 0.018, 0.058);
\tvec3 body = mix(deep_col, shallow_col, absorption);

\tfloat flow_spd = length(UV2);
\tfloat p0 = fract(t * ${f(T.flowPhaseRate)});
\tfloat p1 = fract(p0 + 0.5);
\tfloat p_blend = abs(2.0 * p0 - 1.0);
\tfloat caustic_dist_fade = smoothstep(110.0, 18.0, dist);
\tfloat c_a = caustic_pattern((world_xz - UV2 * (p0 * 1.4)) * 0.45, t);
\tfloat c_b = caustic_pattern((world_xz - UV2 * (p1 * 1.4) + vec2(3.1, 4.7)) * 0.45, t);
\tfloat caustic = mix(c_a, c_b, p_blend);
\tbody += vec3(0.055, 0.14, 0.12) * caustic * smoothstep(3.4, 0.12, depth) * (1.0 - is_vert) * caustic_dist_fade * (max(caustics_strength, 0.0) / ${f(T.defaultCausticsStrength)});
\tfloat god_ray_mask = smoothstep(3.6, 0.18, depth) * (1.0 - is_vert) * caustic_dist_fade;
\tfloat ray_wave = pow(max(0.0, 0.5 + 0.5 * sin(dot(world_xz, vec2(0.75, 0.55)) * 1.4 - t * 0.7 + caustic * 2.2)), 2.5);
\tbody += vec3(0.045, 0.11, 0.105) * ray_wave * god_ray_mask * (max(god_ray_strength, 0.0) / ${f(T.defaultGodRayStrength)});

\tfloat eff_ndotv = mix(max(dot(n_world, view_dir), 0.02), max(max(dot(n_world, view_dir), 0.02), 0.42), is_vert);
\tfloat fresnel = ${f(T.fresnelF0)} + (1.0 - ${f(T.fresnelF0)}) * pow(1.0 - eff_ndotv, 5.0);
\tvec3 refl_dir = normalize(reflect(-view_dir, n_world));
\tvec3 sky_refl_col = sample_sky_fallback(refl_dir, l_dir);
\tvec3 refl_col = sky_refl_col;
\tif (has_planar_refl > 0.5 && v_refl_clip.w > 0.001 && underwater_factor < 0.5) {
\t\tvec2 proj_uv = (v_refl_clip.xy / v_refl_clip.w) * 0.5 + 0.5;
\t\tvec2 refl_uv = clamp(proj_uv + vec2(n_world.x, n_world.z) * ${f(T.planarReflDistort)} * refr_gain * dist_norm_fade, vec2(0.002), vec2(0.998));
\t\tvec3 planar_col = texture(reflection_tex, refl_uv).rgb;
\t\tfloat plane_match = 1.0 - smoothstep(${f(T.planarPlaneToleranceM)}, ${f(T.planarPlaneToleranceM * 3.0)}, abs(v_world_pos.y - water_plane_y));
\t\trefl_col = mix(sky_refl_col, planar_col, clamp(plane_match * (1.0 - is_vert * 0.85), 0.0, 1.0));
\t}

\tfloat body_alpha = clamp(mix(0.08, 0.95, 1.0 - absorption.r) + (${f(T.defaultClarity)} - clamp(clarity, 0.0, 1.0)) * 0.28, 0.06, 0.96);
\tfloat refl_weight = clamp(fresnel * 0.96, 0.02, 0.96);
\tfloat surface_alpha = clamp(body_alpha + refl_weight * (1.0 - body_alpha), 0.06, 0.98);
\tvec3 col = (refl_col * refl_weight + body * body_alpha * (1.0 - refl_weight)) / max(surface_alpha, 0.001);

\tvec3 h_dir = normalize(view_dir + l_dir);
\tfloat r_var = (1.0 - dist_norm_fade) * ${f(T.toksvigRoughnessGain)};
\tfloat r_broad = clamp(0.14 + r_var * 0.65, 0.14, 0.42);
\tfloat a2_broad = r_broad * r_broad;
\tfloat nh1 = max(dot(n_world, h_dir), 0.0);
\tfloat d1 = nh1 * nh1 * (a2_broad - 1.0) + 1.0;
\tfloat spec_broad = a2_broad / max(3.14159 * d1 * d1, 0.0005);

\tfloat r_sparkle = clamp(0.035 + r_var, 0.035, 0.34);
\tfloat a2_sparkle = r_sparkle * r_sparkle;
\tfloat nh2 = max(dot(n_sparkle, h_dir), 0.0);
\tfloat d2 = nh2 * nh2 * (a2_sparkle - 1.0) + 1.0;
\tfloat spec_sparkle = a2_sparkle / max(3.14159 * d2 * d2, 0.0002);
\tcol += sun_color * (spec_broad * max(dot(n_world, l_dir), 0.0) * 0.14 + spec_sparkle * max(dot(n_sparkle, l_dir), 0.0) * 0.48) * (0.25 + 0.75 * dist_norm_fade);

\tvec2 flow_dir = flow_spd > 0.02 ? UV2 / flow_spd : normalize(vec2(0.83, -0.56));
\tvec2 flow_perp = vec2(-flow_dir.y, flow_dir.x);
\tvec2 b_a = vec2((dot(world_xz, flow_dir) - p0 * ${f(T.flowStrideMeters)}) * ${f(T.streakAlongFreq)}, dot(world_xz, flow_perp) * ${f(T.streakAcrossFreq)});
\tvec2 b_b = vec2((dot(world_xz + vec2(4.1, -2.9), flow_dir) - p1 * ${f(T.flowStrideMeters)}) * ${f(T.streakAlongFreq)}, dot(world_xz + vec2(4.1, -2.9), flow_perp) * ${f(T.streakAcrossFreq)});
\tfloat s_a = (value_noise(b_a) + value_noise(b_a + vec2(0.65, 0.12)) + value_noise(b_a + vec2(1.3, -0.1))) / 3.0;
\tfloat s_b = (value_noise(b_b) + value_noise(b_b + vec2(0.65, 0.12)) + value_noise(b_b + vec2(1.3, -0.1))) / 3.0;
\tfloat streak_raw = mix(s_a, s_b, p_blend);
\tfloat streaks = smoothstep(0.54, 0.84, streak_raw) * smoothstep(0.05, 0.35, flow_spd) * (1.0 - is_vert) * dist_norm_fade;
\tcol += mix(horizon_color, vec3(0.65, 0.82, 0.92), 0.5) * streaks * ${f(T.streakHighlightGain)};

\tfloat fall_mask = smoothstep(${f(T.fallVertMin)}, ${f(T.fallVertMax)}, is_vert);
\tfloat surf_slope = length(surf_n.xz) / max(abs(surf_n.y), 0.001);
\tfloat rapid_gate = max(smoothstep(${f(T.rapidsSlopeMin)}, ${f(T.rapidsSlopeMax)}, surf_slope), smoothstep(${f(T.rapidsFlowMin)}, ${f(T.rapidsFlowMax)}, flow_spd));
\tfloat rapid_intensity = rapid_gate * (1.0 - fall_mask);
\tfloat rapid_cell = mix(value_noise(world_xz * ${f(T.rapidsMacroFreq)} - UV2 * (p0 * 2.4)), value_noise((world_xz + vec2(3.7, 5.1)) * ${f(T.rapidsMacroFreq)} - UV2 * (p1 * 2.4)), p_blend);
\tfloat rapid_fine = value_noise(world_xz * ${f(T.rapidsDetailFreq)} - UV2 * (p0 * 3.1));
\tfloat rapids_foam = rapid_intensity * smoothstep(${f(T.rapidsThresholdMin)}, ${f(T.rapidsThresholdMax)}, rapid_cell * 0.65 + rapid_fine * 0.35);

\tfloat shore_band = 1.0 - smoothstep(0.0, ${f(T.shoreFoamMaxDepth)}, depth);
\tfloat shore_n1 = value_noise(world_xz * ${f(T.shoreMacroFreq)} + vec2(t * 0.22, -t * 0.18));
\tfloat shore_n2 = value_noise(world_xz * ${f(T.shoreDetailFreq)} - vec2(t * 0.34, t * 0.27));
\tfloat shore_lace = shore_n1 * 0.52 + shore_n2 * 0.48;
\tfloat shore_pulse = ${f(T.shorePulseAmp)} * sin(t * 1.9 + shore_n1 * 5.0);
\tfloat shore_edge = (1.0 - clamp(depth / ${f(T.shoreFoamMaxDepth)}, 0.0, 1.0)) * ${f(T.shoreEdgeBias)};
\tfloat shore_calm_gate = (flow_spd < 0.25 && wave_height < 0.4) ? 0.0 : 1.0;
\tfloat shore_foam = shore_calm_gate * shore_band * smoothstep(0.64, 0.90, shore_lace + shore_edge + shore_pulse);

\tfloat fall_wave = smoothstep(0.35, 0.86, sin(fall_uv.y * 8.0 + shore_n1 * 3.0) * 0.5 + 0.5);
\tfloat fall_foam = fall_mask * (${f(T.fallBaseWeight)} + ${f(T.fallStreakWeight)} * fall_wave * shore_n2) * 0.45;
\tfloat foam_scale = max(foam_strength, 0.0) / ${f(T.defaultFoamStrength)};
\tfloat foam = clamp(max(max(shore_foam, rapids_foam), fall_foam) * foam_scale, 0.0, 1.0) * (0.25 + 0.75 * dist_norm_fade);
\tvec3 final_col = mix(col, vec3(${FOAM_RGB}), foam * ${f(T.peakFoamOpacity)});
\tfloat alpha = mix(max(surface_alpha, foam * ${f(T.foamAlphaBoostMax)}), clamp(0.68 + foam * 0.14, 0.68, 0.82), fall_mask);

\tif (underwater_factor > 0.001) {
\t\tfloat cos_theta_i = max(0.0, dot(-view_dir, n_world));
\t\tfloat win_mask = smoothstep(${f(T.snellCritCos - 0.05)}, ${f(T.snellCritCos + 0.05)}, cos_theta_i);
\t\tvec3 refr_air_dir = dot(-view_dir, -n_world) < -${f(T.snellCritCos)} ? normalize(refract(-view_dir, -n_world, 1.333)) : normalize(vec3(-view_dir.x, 0.05, -view_dir.z));
\t\tvec3 win_sky = sample_sky_fallback(refr_air_dir, l_dir);
\t\tvec3 tir_col = vec3(${UW_TINT_RGB}) * 0.62 + body * 0.45;
\t\tfloat uw_rays = (caustic * 0.72 + ray_wave * 0.58) * (max(god_ray_strength, 0.0) / ${f(T.defaultGodRayStrength)});
\t\tvec3 uw_surf_col = mix(tir_col, win_sky, win_mask) + vec3(0.06, 0.19, 0.22) * uw_rays * (0.35 + 0.65 * win_mask);
\t\tvec3 uw_atten = exp(-dist * vec3(${UW_EXT_RGB}) * mix(1.4, 0.6, uw_clarity));
\t\tvec3 uw_final = mix(vec3(${UW_TINT_RGB}), uw_surf_col, uw_atten);
\t\tfinal_col = mix(final_col, uw_final, underwater_factor);
\t\talpha = mix(alpha, mix(0.94, 0.52, win_mask), underwater_factor);
\t} else {
\t\tvec3 aerial_dir = -view_dir;
\t\tfloat fg_clear = smoothstep(${f(A.aerialNearMeters)}, ${f(A.aerialMidMeters)}, dist);
\t\tfloat far_mix = smoothstep(${f(A.aerialMidMeters)}, ${f(A.aerialFarMeters)}, dist);
\t\tfloat rayleigh_t = clamp(1.0 - exp(-max(dist - ${f(A.aerialNearMeters)}, 0.0) * max(fog_density, 0.0) * 1.15), 0.0, 0.88) * fg_clear * ${f(A.aerialRayleighGain)};
\t\tvec3 mid_steel = mix(sky_color * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon_color, 0.28), 0.54);
\t\tvec3 far_haze = mix(mix(vec3(0.58, 0.74, 0.92), horizon_color, 0.65), fog_color, 0.42);
\t\tvec3 scatter_col = mix(mid_steel, far_haze, far_mix);
\t\tfloat mie_dot = max(dot(aerial_dir, l_dir), 0.0);
\t\tfloat mie_phase = pow(mie_dot, 4.0) * 0.42 + pow(mie_dot, 24.0) * 0.38;
\t\tscatter_col += sun_color * mie_phase * ${f(A.aerialMieGain)} * far_mix;
\t\tfloat exp_fog = 1.0 - exp(-pow(dist * max(fog_density, 0.0), 2.0));
\t\tfloat total_aerial = clamp(max(rayleigh_t, exp_fog), 0.0, 0.96);
\t\tfinal_col = mix(final_col, scatter_col, total_aerial);
\t}

\tALBEDO = final_col;
\tROUGHNESS = r_sparkle;
\tSPECULAR = 0.5;
\tALPHA = alpha;
}
`;
