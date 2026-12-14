shader_type spatial;
render_mode unshaded, fog_disabled, cull_disabled;
#ifdef ACTOR_SCISSOR
uniform sampler2D albedo_tex : source_color, filter_nearest_mipmap, repeat_enable;
uniform bool has_albedo;
uniform vec4 albedo_col : source_color;
uniform bool actor_vertex_color;
uniform vec2 actor_uv_scale;
uniform vec2 actor_uv_offset;
uniform float actor_alpha_cutoff;
#endif

// Store radial metres as two bytes in the linear, untonemapped depth pass.
void fragment() {
#ifdef ACTOR_SCISSOR
	vec2 uv = UV * actor_uv_scale + actor_uv_offset;
	float alpha = (has_albedo ? texture(albedo_tex, uv).a : 1.0) * albedo_col.a;
	if (actor_vertex_color) { alpha *= COLOR.a; }
	if (alpha < actor_alpha_cutoff) { discard; }
#endif
	float distance_m = length(VERTEX);
	ALBEDO = vec3(floor(distance_m) / 255.0, fract(distance_m), 1.0);
}
