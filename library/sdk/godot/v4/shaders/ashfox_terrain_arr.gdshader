shader_type spatial;
// @ashfox:tuning
uniform sampler2DArray base_arr : source_color, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2DArray ormh_arr : hint_default_white, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2DArray norm_arr : hint_normal, filter_linear_mipmap_anisotropic, repeat_enable;
uniform sampler2D ao_lut : hint_default_white, filter_linear, repeat_disable;
uniform ivec2 orient_mask_bits = ivec2(0, 0);
uniform float pom_enable = 1.0;
uniform float pom_scale : hint_range(0.0, 0.1) = ASHFOX_POM_HEIGHT_SCALE;
uniform float pom_fade_start = ASHFOX_POM_FADE_START_M;
uniform float pom_fade_end = ASHFOX_POM_FADE_END_M;
uniform float pom_mid_max = ASHFOX_POM_MID_TIER_MAX_M;
uniform vec2 macro_scales = vec2(24.0, 96.0);

varying vec3 v_world_pos;
varying vec3 v_world_norm;

float ashfox_cell_hash(vec2 c) {
	return fract(sin(dot(c, vec2(127.1, 311.7))) * 43758.5453123);
}

float ashfox_smooth_noise(vec2 p) {
	vec2 i = floor(p);
	vec2 fr = fract(p);
	vec2 u = fr * fr * (3.0 - 2.0 * fr);
	return mix(mix(ashfox_cell_hash(i), ashfox_cell_hash(i + vec2(1.0, 0.0)), u.x), mix(ashfox_cell_hash(i + vec2(0.0, 1.0)), ashfox_cell_hash(i + vec2(1.0, 1.0)), u.x), u.y);
}

mat2 ashfox_cell_dihedral(vec2 cell) {
	int idx = int(floor(ashfox_cell_hash(cell) * 8.0)) & 7;
	int rot = idx & 3;
	mat2 r = mat2(vec2(1.0, 0.0), vec2(0.0, 1.0));
	if (rot == 1) { r = mat2(vec2(0.0, 1.0), vec2(-1.0, 0.0)); }
	else if (rot == 2) { r = mat2(vec2(-1.0, 0.0), vec2(0.0, -1.0)); }
	else if (rot == 3) { r = mat2(vec2(0.0, -1.0), vec2(1.0, 0.0)); }
	return (idx & 4) != 0 ? r * mat2(vec2(-1.0, 0.0), vec2(0.0, 1.0)) : r;
}

vec2 ashfox_orient_uv(vec2 uv, vec2 cell, mat2 rot_mat, bool do_orient) {
	vec2 local_uv = uv - cell;
	return do_orient ? (rot_mat * (local_uv - 0.5) + 0.5) : local_uv;
}

void vertex() {
	v_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	v_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
}

vec2 ashfox_pom_arr_uv(vec2 base_uv, vec2 ddx_uv, vec2 ddy_uv, vec3 view_dir, vec3 t_vec, vec3 b_vec, vec3 n_vec, float dist, float layer, vec2 cell, mat2 rot_mat, bool do_orient) {
	float fade = 1.0 - smoothstep(pom_fade_start, pom_fade_end, dist);
	if (pom_enable < 0.5 || fade <= 0.002) {
		return base_uv;
	}
	vec3 t_view = vec3(dot(view_dir, t_vec), dot(view_dir, b_vec), max(abs(dot(view_dir, n_vec)), 0.25));
	float layers = mix(4.0, 6.0, 1.0 - clamp(abs(dot(view_dir, n_vec)), 0.0, 1.0));
	float layer_depth = 1.0 / layers;
	float cur_layer = 0.0;
	vec2 delta_uv = ((t_view.xy / t_view.z) * (pom_scale * fade)) / layers;
	vec2 r_ddx = do_orient ? rot_mat * ddx_uv : ddx_uv;
	vec2 r_ddy = do_orient ? rot_mat * ddy_uv : ddy_uv;
	vec2 tex_sz = vec2(textureSize(ormh_arr, 0).xy);
	vec2 dx_px = r_ddx * tex_sz;
	vec2 dy_px = r_ddy * tex_sz;
	float mip_level = max(0.0, 0.5 * log2(max(max(dot(dx_px, dx_px), dot(dy_px, dy_px)), 1e-6)));
	vec2 cur_uv = base_uv;
	float cur_h = 1.0 - textureLod(ormh_arr, vec3(ashfox_orient_uv(cur_uv, cell, rot_mat, do_orient), layer), mip_level).a;
	for (int i = 0; i < 6; i++) {
		if (float(i) >= layers || cur_layer >= cur_h) {
			break;
		}
		cur_uv -= delta_uv;
		cur_layer += layer_depth;
		cur_h = 1.0 - textureLod(ormh_arr, vec3(ashfox_orient_uv(cur_uv, cell, rot_mat, do_orient), layer), mip_level).a;
	}
	vec2 prev_uv = cur_uv + delta_uv;
	float after_h = cur_h - cur_layer;
	float before_h = (1.0 - textureLod(ormh_arr, vec3(ashfox_orient_uv(prev_uv, cell, rot_mat, do_orient), layer), mip_level).a) - (cur_layer - layer_depth);
	float denom = before_h - after_h;
	float w = clamp(-after_h / max(denom, 0.0001), 0.0, 1.0);
	return base_uv + clamp(mix(cur_uv, prev_uv, w) - base_uv, vec2(-0.02), vec2(0.02));
}

void fragment() {
	float layer = clamp(floor(UV2.y * 255.0 + 0.5), 0.0, 63.0);
	float dist = length(CAMERA_POSITION_WORLD - v_world_pos);
	bool far_tier = dist > pom_mid_max;
	int li = int(layer);
	int w = (li < 32) ? orient_mask_bits.x : orient_mask_bits.y;
	bool do_orient = !far_tier && (((uint(w) >> uint(li & 31)) & 1u) != 0u) && (abs(v_world_norm.y) > 0.6);
	vec2 cell = floor(UV + 1e-4);
	mat2 rot_mat = do_orient ? ashfox_cell_dihedral(cell) : mat2(vec2(1.0, 0.0), vec2(0.0, 1.0));
	vec2 ddx_uv = dFdx(UV);
	vec2 ddy_uv = dFdy(UV);
	vec2 pom_uv = (pom_enable > 0.5 && dist <= pom_fade_end) ? ashfox_pom_arr_uv(UV, ddx_uv, ddy_uv, normalize(VIEW), normalize(TANGENT), normalize(BINORMAL), normalize(NORMAL), dist, layer, cell, rot_mat, do_orient) : UV;
	vec2 sample_uv = ashfox_orient_uv(pom_uv, cell, rot_mat, do_orient);
	vec2 gx = do_orient ? rot_mat * ddx_uv : ddx_uv;
	vec2 gy = do_orient ? rot_mat * ddy_uv : ddy_uv;
	vec4 ormh = textureGrad(ormh_arr, vec3(sample_uv, layer), gx, gy);
	float m24 = ashfox_smooth_noise(v_world_pos.xz / max(macro_scales.x, 1.0) + v_world_pos.y * 0.015) * 2.0 - 1.0;
	float m96 = ashfox_smooth_noise(v_world_pos.xz / max(macro_scales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
	float macro = clamp(0.65 * m24 + 0.35 * m96, -1.0, 1.0);
	vec3 macro_tint = mix(vec3(0.97, 0.99, 1.02), vec3(1.03, 1.00, 0.96), macro * 0.5 + 0.5);
	ALBEDO = textureGrad(base_arr, vec3(sample_uv, layer), gx, gy).rgb * (1.0 + 0.07 * macro) * macro_tint;
	if (!far_tier) {
		vec3 map_n = textureGrad(norm_arr, vec3(sample_uv, layer), gx, gy).rgb * 2.0 - 1.0;
		if (do_orient) { map_n.xy = transpose(rot_mat) * map_n.xy; }
		NORMAL_MAP = map_n * 0.5 + 0.5;
	}
	ROUGHNESS = clamp(ormh.g * (1.0 - 0.06 * macro), 0.08, 0.98);
	METALLIC = ormh.b;
	AO = texture(ao_lut, vec2(UV2.x, 0.5)).r * mix(1.0, ormh.r, 0.55);
}
