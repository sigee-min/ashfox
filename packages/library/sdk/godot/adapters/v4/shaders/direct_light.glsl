void light() {
	vec3 sun_view = mat3(VIEW_MATRIX) * sun_dir;
	bool solar = LIGHT_IS_DIRECTIONAL && dot(LIGHT, sun_view) > 0.999;
	float visibility = solar ? min(ATTENUATION, sun_transmission) : ATTENUATION;
	int slot = LIGHT_IS_DIRECTIONAL ? -1 : point_slot(SPECULAR_AMOUNT);
	visibility *= point_visibility(v_wet_world_pos, slot);
	float specular = slot < 0 ? SPECULAR_AMOUNT : 1.0;
	float diffuse = max(dot(NORMAL, LIGHT), 0.0);
#ifdef ASHFOX_HAS_DIRECT_CREVICE
	visibility *= ashfoxPomDirectCrevice(v_pom_ao, diffuse);
#endif
	DIFFUSE_LIGHT += LIGHT_COLOR * (diffuse * visibility / PI);
	vec3 halfway = normalize(LIGHT + VIEW);
	float gloss = 1.0 - ROUGHNESS;
	float highlight = max(dot(NORMAL, halfway), 0.0);
	highlight *= highlight;
	highlight *= highlight;
	highlight *= highlight;
	vec3 f0 = voxel_optics.x < 0.0 ? ALBEDO : vec3(voxel_optics.x);
	float coat = voxel_optics.z * (1.0 - voxel_optics.w) * highlight * highlight;
	vec3 response = f0 * (gloss / 0.04) + vec3(coat);
	SPECULAR_LIGHT += LIGHT_COLOR * response * (highlight * diffuse * visibility * specular / PI);
}
