	func _bind_lighting(sun: Dictionary) -> void:
		var owner_id := get_instance_id()
		if _sun_light != null and is_instance_valid(_sun_light):
			var sun_state := {"color": sun.color, "energy": sun.energy, "direction": sun.direction}
			_push_owner(_sun_light, _LOOK_OWNER_SUN, owner_id, {"color": _sun_light.light_color, "energy": _sun_light.light_energy, "transform": _sun_light.transform}, sun_state)
			if _is_top_owner(_sun_light, _LOOK_OWNER_SUN, owner_id):
				_sun_light.light_color = sun.color
				_sun_light.light_energy = sun.energy
				var up := Vector3.FORWARD if absf(sun.direction.y) > 0.999 else Vector3.UP
				_sun_light.look_at_from_position(sun.direction * WORLD_ATMO_TUNING.skyRadius, Vector3.ZERO, up)
		if _owned_env != null and _owned_sky != null and _owned_sky_mat != null:
			var t := WORLD_ATMO_TUNING
			var clouds: Dictionary = _look.get("clouds", {})
			var overcast := clampf(clampf(float(clouds.get("coverage", 0.0)), 0.0, 1.0) * clampf(_cloud_density, 0.0, 1.0), 0.0, 1.0)
			var sky_lin := _linear_rgb(_look.skyBounceRgb)
			var sky_lum := _luma_709(sky_lin)
			var day := float(sun.get("day", 1.0))
			var night := active_time_stage == "night"
			_owned_sky_mat.rayleigh_color = _aerial_sky_color.lerp(_aerial_horizon_color, overcast * 0.65)
			_owned_sky_mat.rayleigh_coefficient = lerpf(2.0, 0.65, overcast)
			_owned_sky_mat.mie_color = _aerial_horizon_color
			_owned_sky_mat.mie_coefficient = 0.005 + clampf(float(_look.get("mieHalo", 0.0)), 0.0, 2.0) * 0.015 + overcast * 0.06
			_owned_sky_mat.mie_eccentricity = lerpf(0.8, 0.25, overcast)
			_owned_sky_mat.turbidity = 2.0 + overcast * 28.0 + clampf(float(_look.get("alpenglow", 0.0)), 0.0, 1.5) * 4.0
			_owned_sky_mat.ground_color = _rgb8(_look.groundBounceRgb)
			_owned_sky_mat.energy_multiplier = maxf(0.0, sky_lum * (float(t.skyNightSunScale) + (1.0 - float(t.skyNightSunScale)) * day))
			_owned_sky_mat.sun_disk_scale = 0.0 if (night or float(sun.energy) <= 0.0) else 1.0
			_owned_env.background_mode = Environment.BG_SKY
			_owned_env.sky = _owned_sky
			_owned_env.ambient_light_source = Environment.AMBIENT_SOURCE_SKY
			_owned_env.ambient_light_sky_contribution = 1.0
			_owned_env.ambient_light_color = sky_lin.linear_to_srgb() if sky_lum > 0.0 else Color.BLACK
			_owned_env.ambient_light_energy = maxf(0.0, sky_lum)
			var has_mist := _look.has("valleyMist")
			var mist: Dictionary = _look.get("valleyMist", {})
			var mist_density := maxf(0.0, float(mist.get("density", 0.0)) * float(t.valleyMistExtinctionScale)) if has_mist else 0.0
			_owned_env.fog_mode = Environment.FOG_MODE_EXPONENTIAL
			_owned_env.fog_enabled = _aerial_fog_density > 0.0 or mist_density > 0.0
			_owned_env.fog_light_color = _aerial_fog_color
			_owned_env.fog_density = _aerial_fog_density
			_owned_env.fog_height = float(mist.get("altitude", 0.0)) if has_mist else float(manifest.get("seaLevel", 0.0))
			_owned_env.fog_height_density = mist_density if has_mist else (maxf(0.0, float(_look.get("fogHeightFalloff", 0.0))) if _aerial_fog_density > 0.0 else 0.0)
			_owned_env.fog_aerial_perspective = clampf(overcast * 0.5 + 0.15, 0.0, 1.0) if _owned_env.fog_enabled else 0.0
			_owned_env.fog_sky_affect = clampf(_aerial_fog_density * 50.0, 0.0, 1.0) if _owned_env.fog_enabled else 0.0
			# Apply exposureEv exactly once to native tonemap exposure (2^EV linear factor).
			_owned_env.tonemap_exposure = pow(2.0, float(_look.exposureEv))
		_apply_wetness_to_material_targets()

	func _bind_lit_surface(mi: MeshInstance3D, surface: int, role: String, mat: Material, owned: Dictionary) -> void:
		var atlas: Dictionary = mi.mesh.surface_tables.get(surface, {}) if mi.mesh is AshfoxWorldBatch.SurfaceMesh else {}
		if role == "terrain":
			_ensure_terrain_variants()
			if not atlas.is_empty() and _terrain_atlas.is_empty():
				for sm in [_terrain_material, _terrain_mid_material, _terrain_far_material]:
					_bind_surface_layers(sm, atlas)
				_terrain_atlas = atlas
			# The exported UV2 ramp is shared. A horizon or LOD without AO may load first.
			if mat is BaseMaterial3D and mat.ao_texture != null:
				for sm in [_terrain_material, _terrain_mid_material, _terrain_far_material]:
					if sm.get_shader_parameter("ao_lut") == null:
						sm.set_shader_parameter("ao_lut", mat.ao_texture)
			_track_terrain_surface(mi, surface, atlas)
		elif mat is BaseMaterial3D and mi.mesh is ArrayMesh and mi.mesh.surface_get_format(surface) & Mesh.ARRAY_FORMAT_CUSTOM3:
			mi.set_surface_override_material(surface, _baked_surface_material(mat, atlas, owned))
