import { DEFAULT_ASHFOX_SETTINGS } from '../../settings';

/**
 * Godot 4 spatial shader (`ashfox_world_water.gdshader`) implementing all 6 AAA layers:
 * Beer-Lambert depth absorption, dual-phase flow-advected normals (`UV2`), Schlick Fresnel + GGX
 * sun glint, shoreline contact foam, shallow underwater caustics, and voxel-block toggle (`water_mode`).
 */
export const GD_WORLD_WATER_SHADER = `shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, specular_schlick_ggx;

uniform sampler2D ripple_map : hint_normal, repeat_enable;
uniform sampler2D depth_texture : hint_depth_texture, filter_linear_mipmap;
uniform float water_mode : hint_range(0.0, 1.0) = ${DEFAULT_ASHFOX_SETTINGS.water.style === 'voxel_block' ? '1.0' : '0.0'};
uniform float flow_speed : hint_range(0.0, 10.0) = ${DEFAULT_ASHFOX_SETTINGS.water.flowSpeed.toFixed(2)};
uniform float clarity : hint_range(0.0, 1.0) = ${DEFAULT_ASHFOX_SETTINGS.water.clarity.toFixed(2)};
uniform float foam_strength : hint_range(0.0, 2.0) = ${DEFAULT_ASHFOX_SETTINGS.water.foamStrength.toFixed(2)};
uniform float caustics_strength : hint_range(0.0, 2.0) = ${DEFAULT_ASHFOX_SETTINGS.water.causticsStrength.toFixed(2)};
uniform float water_time = 0.0;
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform vec3 sky_color : source_color = vec3(0.36, 0.58, 0.83);
uniform vec3 horizon_color : source_color = vec3(0.78, 0.87, 0.96);

varying vec3 v_world_pos;
varying vec3 v_world_norm;

void vertex() {
\tv_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
\tv_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
}

vec3 sample_flow_normal(vec2 uv_coord, vec2 flow_vec, float t) {
\tfloat speed = length(flow_vec);
\tvec2 dir = speed > 0.05 ? flow_vec / speed : vec2(0.0);
\tfloat p0 = fract(t * 0.42);
\tfloat p1 = fract(t * 0.42 + 0.5);
\tfloat blend = abs(2.0 * p0 - 1.0);
\tvec2 uv_a = speed > 0.05 ? uv_coord - dir * p0 : uv_coord + vec2(t * 0.04, t * 0.025);
\tvec2 uv_b = speed > 0.05 ? uv_coord - dir * p1 : uv_coord - vec2(t * 0.032, -t * 0.038);
\tvec3 n_a = texture(ripple_map, uv_a).xyz * 2.0 - 1.0;
\tvec3 n_b = texture(ripple_map, uv_b).xyz * 2.0 - 1.0;
\tvec3 tn = normalize(mix(n_a, n_b, blend));
\treturn normalize(vec3(tn.x * 0.65, 1.0, tn.y * 0.65));
}

void fragment() {
\tfloat voxel = step(0.5, water_mode);
\tfloat flow_t = water_time * flow_speed;
\tfloat t = voxel > 0.5 ? floor(flow_t * 6.0) / 6.0 : flow_t;
\tvec2 active_uv = voxel > 0.5 ? (floor(UV * 128.0) + 0.5) / 128.0 : UV;
\tvec3 surf_n = normalize(v_world_norm);
\tfloat is_vert = 1.0 - abs(surf_n.y);
\tvec3 n_world = normalize(mix(sample_flow_normal(active_uv, UV2, t), surf_n, clamp(is_vert * 0.85, 0.0, 1.0)));

\tfloat raw_d = texture(depth_texture, SCREEN_UV).x;
\tvec3 ndc = vec3(SCREEN_UV * 2.0 - 1.0, raw_d);
\tvec4 view_pos = INV_PROJECTION_MATRIX * vec4(ndc, 1.0);
\tview_pos.xyz /= max(view_pos.w, 0.0001);
\tfloat depth = clamp(VERTEX.z - view_pos.z, 0.0, 32.0);

\tvec3 absorption = exp(-depth * vec3(0.42, 0.14, 0.07));
\tvec3 shallow_col = vec3(0.14, 0.46, 0.38);
\tvec3 deep_col = vec3(0.015, 0.09, 0.19);
\tvec3 body = mix(deep_col, shallow_col, absorption);

\tfloat caustic = pow(clamp(0.5 + 0.25 * (sin(v_world_pos.x * 2.0 + t * 1.9) + cos(v_world_pos.z * 2.2 - t * 1.6)), 0.0, 1.0), 3.0);
\tbody += vec3(0.18, 0.32, 0.28) * caustic * smoothstep(3.5, 0.15, depth) * (1.0 - is_vert) * (caustics_strength / 0.45);

\tvec3 view_dir = normalize(CAMERA_POSITION_WORLD - v_world_pos);
\tfloat fresnel = 0.02 + 0.98 * pow(1.0 - max(dot(n_world, view_dir), 0.02), 5.0);
\tvec3 sky_refl = mix(horizon_color, sky_color, pow(clamp(reflect(-view_dir, n_world).y * 0.5 + 0.5, 0.0, 1.0), 0.7));
\tvec3 col = mix(body, sky_refl, clamp(fresnel * 0.88, 0.04, 0.92));

\tvec3 l_dir = normalize(sun_dir);
\tvec3 h_dir = normalize(view_dir + l_dir);
\tfloat rough = voxel > 0.5 ? 0.16 : 0.085;
\tfloat a2 = rough * rough;
\tfloat nh = max(dot(n_world, h_dir), 0.0);
\tfloat denom = nh * nh * (a2 - 1.0) + 1.0;
\tcol += sun_color * (a2 / max(3.14159 * denom * denom, 0.0005)) * max(dot(n_world, l_dir), 0.0) * 0.28;

\tfloat shore_wave = 0.5 + 0.5 * sin(depth * 14.0 - t * 2.6);
\tfloat shore_foam = (1.0 - smoothstep(0.0, 0.65, depth)) * smoothstep(0.32, 0.75, shore_wave);
\tfloat foam = clamp(max(shore_foam, is_vert * 0.75) * (foam_strength / 0.65), 0.0, 1.0);
\tif (voxel > 0.5) {
\t\tfoam = step(0.45, foam) * 0.85;
\t}

\tALBEDO = mix(col, vec3(0.92, 0.96, 1.0), foam * 0.82);
\tROUGHNESS = rough;
\tSPECULAR = 0.5;
\tfloat base_alpha = clamp(mix(0.52, 0.95, 1.0 - absorption.r) + (0.7 - clarity) * 0.3, 0.25, 0.96);
\tALPHA = max(base_alpha, foam * 0.92);
}
`;
