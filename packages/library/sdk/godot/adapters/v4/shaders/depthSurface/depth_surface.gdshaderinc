// Godot 4 Forward+ Look P2-C producer include (depth-writing POM + water refraction/SSR handoff).
// Reversed-Z NDC depth convention (near=1.0, far=0.0).

float ashfox_ds_pom_effective_steps(float base_steps) {
	if (base_steps <= 0.0) return 0.0;
	if (base_steps <= 6.0) return 12.0;
	if (base_steps <= 8.0) return 20.0;
	return 32.0;
}

float ashfox_ds_pom_depth_offset_m(float hit_norm, float depth_m, float n_dot_v) {
	float h = clamp(hit_norm, 0.0, 1.0);
	float d = max(depth_m, 0.0);
	if (h <= 0.0 || d <= 0.0) return 0.0;
	return min(h * d / max(n_dot_v, 0.15), min(d * 4.0, 0.25));
}

float ashfox_ds_pom_projected_depth_reversed(float view_z, float delta_ray_m, float p22, float p32, int is_ortho) {
	float z_new = max(view_z, 0.001) + max(delta_ray_m, 0.0);
	float clip_z = p22 * (-z_new) + p32;
	float clip_w = is_ortho != 0 ? 1.0 : z_new;
	return clamp(clip_z / clip_w, 0.0, 1.0);
}

bool ashfox_ds_water_uv_inside(vec2 uv, float margin) {
	return uv.x > margin && uv.x < 1.0 - margin && uv.y > margin && uv.y < 1.0 - margin;
}

vec3 ashfox_ds_water_composite_once(vec3 body, vec3 env_miss, vec3 ssr_rgb, float ssr_conf, float fresnel_w, vec3 sun_spec) {
	vec3 refl = mix(env_miss, ssr_rgb, clamp(ssr_conf, 0.0, 1.0));
	return mix(body, refl, clamp(fresnel_w, 0.0, 1.0)) + sun_spec;
}
