shader_type spatial;
render_mode cull_disabled, depth_prepass_alpha;
uniform sampler2D albedo_tex : source_color, filter_nearest_mipmap, repeat_enable;
uniform vec4 albedo_col = vec4(1.0);
uniform float alpha_cut = 0.5;
uniform float rough_val = 0.96;
uniform float flora_time = 0.0;
uniform float flora_amp = 0.14;
uniform float flora_freq = 1.6;
uniform vec3 sun_dir = vec3(0.45, 0.78, -0.42);
varying vec3 v_vn;
varying vec3 v_world_pos;
varying vec3 v_world_norm;
void vertex() {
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
		float bend_w = t_sway * t_sway;
		float y_arm = blade_h * t_sway;
		vec2 raw_disp = (vec2(0.82, 0.57) * gust + vec2(-0.57, 0.82) * flutter) * (flora_amp * blade_h * bend_w);
		float max_horiz = 0.34 * y_arm;
		float raw_len = length(raw_disp);
		vec2 disp_xz = raw_disp * (max_horiz / (max_horiz + raw_len));
		float dy_world = -y_arm + sqrt(max(0.0, y_arm * y_arm - dot(disp_xz, disp_xz)));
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
	v_world_pos = (MODEL_MATRIX * vec4(VERTEX, 1.0)).xyz;
	v_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
}
void fragment() {
	vec4 c = texture(albedo_tex, UV) * albedo_col * COLOR;
	vec3 sdir = normalize(sun_dir);
	vec3 vdir = normalize(CAMERA_POSITION_WORLD - v_world_pos);
	vec3 wn = normalize(v_world_norm);
	vec3 sss_half = normalize(sdir + wn * 0.45);
	float back_dot = pow(clamp(dot(vdir, -sss_half), 0.0, 1.0), 2.2);
	float wrap_sun = clamp(0.35 - 0.65 * dot(wn, sdir), 0.0, 1.0);
	float hemi_up = 0.5 + 0.5 * wn.y;
	float day_fade = max(0.15, clamp(sdir.y * 1.5 + 0.35, 0.0, 1.0));
	vec3 sss_col = vec3(0.58, 0.74, 0.24);
	ALBEDO = c.rgb;
	ALPHA = c.a;
	ALPHA_SCISSOR_THRESHOLD = alpha_cut;
	ROUGHNESS = rough_val;
	NORMAL = normalize(v_vn);
	BACKLIGHT = sss_col * 0.48 * day_fade;
	EMISSION = c.rgb * (sss_col * (back_dot * 0.36 + wrap_sun * 0.07) + mix(vec3(0.04, 0.06, 0.04), vec3(0.10, 0.14, 0.06), hemi_up)) * day_fade;
}
