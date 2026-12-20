shader_type canvas_item;
render_mode blend_disabled, unshaded;

// Ping-pong LPV propagation shader for Godot 4 RGBAH tiled slice textures (Track A, #3047).
uniform sampler2D src_sh : filter_nearest, repeat_disable;
uniform sampler2D geom_opacity : filter_nearest, repeat_disable;
uniform sampler2D geom_albedo : filter_nearest, repeat_disable;
uniform vec2 atlas_size = vec2(800.0, 80.0);
uniform float brick_stride = 10.0;
uniform float channel_selector = 0.0;

vec4 fetch_at(sampler2D tex, vec2 coord) {
	vec2 uv = (clamp(coord, vec2(0.0), atlas_size - vec2(1.0)) + vec2(0.5)) / atlas_size;
	return texture(tex, uv);
}

void fragment() {
	vec2 tc = floor(FRAGCOORD.xy);
	float slice_w = brick_stride * brick_stride;
	vec2 brick_origin = vec2(floor(tc.x / slice_w) * slice_w, floor(tc.y / brick_stride) * brick_stride);
	float lx = tc.x - brick_origin.x;
	float py = floor(lx / brick_stride);
	float px = lx - py * brick_stride;
	float pz = tc.y - brick_origin.y;
	vec3 p = vec3(px, py, pz);

	vec4 self_sh = fetch_at(src_sh, tc);
	vec4 self_geom = fetch_at(geom_opacity, tc);
	float self_pass = clamp(1.0 - self_geom.r * (1.0 - self_geom.g), 0.0, 1.0);
	vec4 out_sh = self_sh;

	vec3 dirs[6] = vec3[](
		vec3(1.0, 0.0, 0.0),
		vec3(-1.0, 0.0, 0.0),
		vec3(0.0, 1.0, 0.0),
		vec3(0.0, -1.0, 0.0),
		vec3(0.0, 0.0, 1.0),
		vec3(0.0, 0.0, -1.0)
	);

	for (int i = 0; i < 6; i++) {
		vec3 df = dirs[i];
		vec3 np = p - df;
		if (np.x < 0.0 || np.x >= brick_stride || np.y < 0.0 || np.y >= brick_stride || np.z < 0.0 || np.z >= brick_stride) {
			continue;
		}
		vec2 nc = vec2(brick_origin.x + np.y * brick_stride + np.x, brick_origin.y + np.z);
		vec4 n_sh = fetch_at(src_sh, nc);
		float flux = max(n_sh.x * 0.28209479 + dot(n_sh.yzw, df) * 0.48860251, 0.0);
		if (self_pass <= 0.01) {
			continue;
		}
		float e = flux * 0.25 * self_pass;
		out_sh += vec4(e * 0.28209479, df * (e * 0.48860251));
		vec4 wall_geom = fetch_at(geom_opacity, nc);
		float wall_pass = clamp(1.0 - wall_geom.r * (1.0 - wall_geom.g), 0.0, 1.0);
		if (wall_pass <= 0.01) {
			float out_flux = max(self_sh.x * 0.28209479 + dot(self_sh.yzw, -df) * 0.48860251, 0.0);
			vec3 wall_alb = fetch_at(geom_albedo, nc).rgb;
			float ch_alb = channel_selector < 0.5 ? wall_alb.r : (channel_selector < 1.5 ? wall_alb.g : wall_alb.b);
			float be = out_flux * ch_alb * 0.65 * 0.25;
			out_sh += vec4(be * 0.28209479, df * (be * 0.48860251));
		}
	}
	COLOR = out_sh;
}
