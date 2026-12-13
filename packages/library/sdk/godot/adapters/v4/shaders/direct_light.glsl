void light() {
	vec3 sun_view = mat3(VIEW_MATRIX) * sun_dir;
	bool solar = LIGHT_IS_DIRECTIONAL && dot(LIGHT, sun_view) > 0.999;
	float visibility = solar ? min(ATTENUATION, sun_transmission) : ATTENUATION;
	if (!LIGHT_IS_DIRECTIONAL) {
		visibility *= point_visibility(v_wet_world_pos, mat3(INV_VIEW_MATRIX) * LIGHT);
	}
	float diffuse = max(dot(NORMAL, LIGHT), 0.0);
	DIFFUSE_LIGHT += LIGHT_COLOR * (diffuse * visibility / PI);
	vec3 halfway = normalize(LIGHT + VIEW);
	float gloss = 1.0 - ROUGHNESS;
	float highlight = max(dot(NORMAL, halfway), 0.0);
	highlight *= highlight;
	highlight *= highlight;
	highlight *= highlight;
	SPECULAR_LIGHT += LIGHT_COLOR * (highlight * gloss * diffuse * visibility * SPECULAR_AMOUNT / PI);
}
