shader_type spatial;
render_mode cull_disabled, depth_prepass_alpha, fog_disabled;
uniform sampler2D albedo_tex : source_color, filter_nearest_mipmap, repeat_enable;
uniform vec4 albedo_col = vec4(1.0);
uniform float alpha_cut = 0.5;
uniform float rough_val = 0.96;
uniform float flora_time = 0.0;
uniform float flora_amp = 0.09;
uniform float flora_freq = 1.45;
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
uniform vec3 sun_color : source_color = vec3(1.0, 0.96, 0.88);
uniform vec3 sky_color : source_color = vec3(0.28, 0.50, 0.79);
uniform vec3 horizon_color : source_color = vec3(0.81, 0.89, 0.97);
uniform vec3 fog_color : source_color = vec3(0.81, 0.89, 0.97);
uniform float fog_density = 0.0012;
uniform float camera_subterranean_factor = 0.0;
varying vec3 v_vn;
varying vec3 v_world_norm;
varying vec3 v_view_dir;
varying float v_flora_fade;
varying vec4 vAshfoxAerial;

void vertex() {
	vec3 cam_pos = INV_VIEW_MATRIX[3].xyz;
	vec3 base_world = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	float cam_dist = length(cam_pos - base_world);
	float flora_collapse = flora_freq > 1.3 ? (1.0 - smoothstep(95.0, 130.0, cam_dist)) : 1.0;
	v_flora_fade = flora_collapse;
	float t_sway = UV2.y;
	if (t_sway > 0.0) {
		float h_packed = floor(UV2.x);
		float phase01 = UV2.x - h_packed;
		float blade_h = max(0.15, h_packed * 0.015625);
		float inst_phase = fract(MODEL_MATRIX[3].x * 0.11 + MODEL_MATRIX[3].z * 0.08);
		float root_phase = fract(phase01 + inst_phase) * 6.2831853;
		float t_wind = flora_time * flora_freq;
		float gust = (0.32 + 0.68 * sin(t_wind + root_phase)) * (0.72 + 0.28 * sin(t_wind * 0.41 + root_phase * 1.7));
		float flutter = 0.24 * sin(t_wind * 1.73 + root_phase * 3.17);
		float bend_w = t_sway * t_sway * flora_collapse;
		float y_arm = blade_h * t_sway;
		vec2 raw_disp = (vec2(0.82, 0.57) * gust + vec2(-0.57, 0.82) * flutter) * (flora_amp * blade_h * bend_w);
		float max_horiz = 0.34 * y_arm * flora_collapse;
		float raw_len = length(raw_disp);
		vec2 disp_xz = raw_disp * (max_horiz / max(max_horiz + raw_len, 1e-6)) * flora_collapse;
		float dy_world = -y_arm + sqrt(max(0.0, y_arm * y_arm * flora_collapse * flora_collapse - dot(disp_xz, disp_xz)));
		vec3 world_disp = vec3(disp_xz.x, dy_world, disp_xz.y);
		vec3 c0 = MODEL_MATRIX[0].xyz;
		vec3 c1 = MODEL_MATRIX[1].xyz;
		vec3 c2 = MODEL_MATRIX[2].xyz;
		VERTEX += vec3(
			dot(world_disp, c0) / max(1e-8, dot(c0, c0)),
			dot(world_disp, c1) / max(1e-8, dot(c1, c1)),
			dot(world_disp, c2) / max(1e-8, dot(c2, c2))
		);
	}
	v_vn = normalize(MODELVIEW_NORMAL_MATRIX * NORMAL);
	vec3 world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	v_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
	vec3 cam_vec = cam_pos - world_pos;
	float aerial_dist = length(cam_vec);
	vec3 view_dir = cam_vec / max(aerial_dist, 0.0001);
	v_view_dir = view_dir;

	float fg_clear = smoothstep(36.0, 210.0, aerial_dist);
	float far_mix = smoothstep(210.0, 860.0, aerial_dist);
	float fog_den = max(fog_density, 0.0);
	float rayleigh_t = clamp(1.0 - exp(-max(aerial_dist - 36.0, 0.0) * fog_den * 1.15), 0.0, 0.88) * fg_clear * 0.88;
	vec3 mid_steel = mix(sky_color * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon_color, 0.28), 0.54);
	vec3 far_haze = mix(mix(vec3(0.58, 0.74, 0.92), horizon_color, 0.65), fog_color, 0.42);
	vec3 scatter_col = mix(mid_steel, far_haze, far_mix);
	float m = max(dot(-view_dir, normalize(sun_dir)), 0.0);
	float m2 = m * m;
	float m4 = m2 * m2;
	float m8 = m4 * m4;
	float m24 = m8 * m8 * m8;
	scatter_col += sun_color * (m4 * 0.42 + m24 * 0.38) * 0.28 * far_mix;
	vec3 sub_shadow = vec3(0.0024, 0.0034, 0.0056);
	float sub_mix = clamp(camera_subterranean_factor * 0.85, 0.0, 1.0);
	scatter_col = mix(scatter_col, sub_shadow, sub_mix);
	float fog_d = aerial_dist * fog_den;
	float exp_fog = 1.0 - exp(-(fog_d * fog_d));
	vAshfoxAerial = vec4(scatter_col, clamp(max(rayleigh_t, exp_fog), 0.0, 0.96));
}

void fragment() {
	if (v_flora_fade <= 0.002) {
		discard;
	}
	vec4 c = texture(albedo_tex, UV) * albedo_col * COLOR;
	vec3 sdir = normalize(sun_dir);
	vec3 vdir = normalize(v_view_dir);
	vec3 wn = normalize(v_world_norm);
	vec3 sss_half = normalize(sdir + wn * 0.45);
	float sss_raw = clamp(dot(vdir, -sss_half), 0.0, 1.0);
	float back_dot = sss_raw * sss_raw;
	float wrap_sun = clamp(0.35 - 0.65 * dot(wn, sdir), 0.0, 1.0);
	float hemi_up = 0.5 + 0.5 * wn.y;
	float day_fade = max(0.15, clamp(sdir.y * 1.5 + 0.35, 0.0, 1.0));
	vec3 sss_col = vec3(0.58, 0.74, 0.24);
	ALBEDO = mix(c.rgb, vAshfoxAerial.rgb, vAshfoxAerial.a);
	ALPHA = c.a;
	ALPHA_SCISSOR_THRESHOLD = alpha_cut;
	ROUGHNESS = rough_val;
	NORMAL = normalize(v_vn);
	BACKLIGHT = sss_col * 0.48 * day_fade;
	EMISSION = c.rgb * (sss_col * (back_dot * 0.36 + wrap_sun * 0.07) + mix(vec3(0.04, 0.06, 0.04), vec3(0.10, 0.14, 0.06), hemi_up)) * day_fade;
}
