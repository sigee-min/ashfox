shader_type spatial;
render_mode unshaded, fog_disabled, cull_disabled;
// Store radial metres as two bytes in the linear, untonemapped depth pass.
void fragment() {
	float distance_m = length(VERTEX);
	ALBEDO = vec3(floor(distance_m) / 255.0, fract(distance_m), 1.0);
}
