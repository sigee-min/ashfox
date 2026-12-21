	var _water_by_body: Dictionary = {}
	var _water_shader: Shader

	func _water_uniforms(resolved: ResolvedWater) -> Dictionary:
		return {
			"uWaterAbsorbCoeff": resolved.extinctionPerMeter,
			"uWaterShoreAbsorbCoeff": resolved.shoreExtinctionPerMeter,
			"uWaterShallowCol": resolved.scatterAlbedo,
			"fresnel_f0": resolved.fresnelF0,
			"fresnel_max": resolved.fresnelMax,
			"min_alpha": resolved.minSurfaceAlpha,
			"ggx_roughness": resolved.ggxRoughness,
			"toksvig_m": resolved.toksvigDistMeters,
			"toksvig_gain": resolved.toksvigRoughnessGain,
			"refraction": resolved.refractionStrength,
			"caustics_strength": resolved.causticStrength,
			"uFoamStyle": float(AshfoxWorldWire.WATER.foamStyle[2].find(resolved.foamStyle)),
			"foam_strength": resolved.foamStrength,
			"uFoamBandWidthM": resolved.foamBandWidthM,
			"uFoamPersistenceS": resolved.foamPersistenceS,
			"wave_height": resolved.waveScale,
			"uChoppiness": resolved.choppiness,
			"flow_speed": resolved.flowSpeedScale,
			"clarity": resolved.clarity,
			"god_ray_strength": resolved.godRayStrength,
			"underwater_clarity": resolved.underwaterClarity,
		}

	func _water_standard_material(index: int, base: Material, depth_m: float = NAN) -> Material:
		var bodies: Array = manifest.get("water", [])
		if bodies.is_empty() or index < 0 or index >= bodies.size():
			return _water_material
		var ripple: Texture2D = base.normal_texture if base is BaseMaterial3D else null
		var depth_key: Variant = depth_m if is_finite(depth_m) and depth_m >= 0.0 else null
		var key: Array = [index, ripple, depth_key]
		if _water_by_body.has(key):
			return _water_by_body[key]
		var bm := (_water_material as StandardMaterial3D).duplicate(false) as StandardMaterial3D
		var resolved := ResolvedWater.new(bodies[index])
		# Godot 4 BaseMaterial3D dielectric reflectance: F0 = 0.16 * metallic_specular^2.
		bm.roughness = clampf(resolved.ggxRoughness, 0.0, 1.0)
		bm.metallic = 0.0
		bm.metallic_specular = clampf(sqrt(maxf(0.0, resolved.fresnelF0) / 0.16), 0.0, 1.0)
		var refr := maxf(0.0, resolved.refractionStrength)
		# Screen-space refraction requires Forward+ or Mobile (unsupported on Compatibility).
		bm.refraction_enabled = refr > 0.0
		bm.refraction_scale = refr
		bm.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		var unsupported: Array[String] = ["fresnelMax"]
		var transmittance := Vector3.ONE
		if depth_key != null:
			var d := float(depth_key)
			transmittance = Vector3(
				exp(-maxf(0.0, resolved.extinctionPerMeter.x) * d),
				exp(-maxf(0.0, resolved.extinctionPerMeter.y) * d),
				exp(-maxf(0.0, resolved.extinctionPerMeter.z) * d),
			)
			var base_col := bm.albedo_color
			bm.albedo_color = Color(base_col.r * transmittance.x, base_col.g * transmittance.y, base_col.b * transmittance.z, base_col.a)
		else:
			# No invented depth: report absorption unsupported until real scene depth (m) is supplied.
			unsupported.append("extinctionPerMeter_requires_scene_depth_m")
		bm.set_meta("ashfox_water_binding", {
			"bodyIndex": index, "id": resolved.id,
			"ggxRoughness": bm.roughness, "fresnelF0": resolved.fresnelF0, "fresnelMax": resolved.fresnelMax,
			"metallicSpecular": bm.metallic_specular, "refractionStrength": refr,
			"extinctionPerMeter": resolved.extinctionPerMeter, "depthM": depth_key,
			"transmittance": transmittance,
			"units": {"extinctionPerMeter": "m^-1", "depthM": "m", "roughness": "dimensionless", "refractionScale": "screen_uv"},
			"rendererRequirement": "Forward+ or Mobile for screen-space refraction; Compatibility lacks refraction pass",
			"unsupported": unsupported,
		})
		_water_by_body[key] = bm
		return bm

	func _body_material(index: int, base: Material, depth_m: float = NAN) -> Material:
		if _water_material is StandardMaterial3D:
			return _water_standard_material(index, base, depth_m)
		if _water_material is BaseMaterial3D:
			return _water_material
		var bodies: Array = manifest.get("water", [])
		if bodies.is_empty() and not (_water_material is ShaderMaterial):
			return _water_material if _water_material != null else base
		if index < 0 or index >= bodies.size():
			index = 0
		# Horizon and chunk surfaces can share a body but use different ripple maps.
		var ripple: Texture2D = base.normal_texture if base is BaseMaterial3D else null
		var key: Array = [index, ripple]
		if _water_by_body.has(key):
			return _water_by_body[key]
		var sm: ShaderMaterial
		if _water_material is ShaderMaterial:
			sm = _water_material.duplicate() as ShaderMaterial
		else:
			if _water_shader == null:
				_water_shader = Shader.new()
				_water_shader.code = WATER_SHADER
			sm = ShaderMaterial.new()
			sm.shader = _water_shader
		var params: Dictionary = {} if bodies.is_empty() else _water_uniforms(ResolvedWater.new(bodies[index]))
		params.uWaterCausticOctaves = float(_tier.waterCausticOctaves)
		if ripple != null:
			params.ripple_map = ripple
			params.uHasRippleMap = 1.0
		_set_water_uniforms(sm, params)
		_water_by_body[key] = sm
		return sm

	func _bind_water_surfaces(mi: MeshInstance3D) -> void:
		var mesh: AshfoxWorldBatch.SurfaceMesh = mi.mesh as AshfoxWorldBatch.SurfaceMesh
		for surface in range(_surface_count(mi)):
			var index: int = mesh.water_bodies.get(surface, 0) if mesh != null else 0
			var mat: Material = _body_material(index, mi.mesh.surface_get_material(surface))
			mi.set_surface_override_material(surface, mat)
			_track_water_mat(mi.get_active_material(surface))

	func set_water_material(mat: Material) -> void:
		if _disposed:
			return
		_water_material = mat
		_water_by_body.clear()
		_water_mat_refs.clear()
		_water_base_mats.clear()
		_water_shader_mats.clear()
		_deliver(_water_meshes, _bind_water_surfaces)

	func _push_world_mats(batch: Callable) -> void:
		for mats in [_terrain_arr_mats, _flora_mats, _water_shader_mats]:
			_deliver(mats, batch)

	func _push_wetness_params() -> void:
		_push_world_mats(_apply_wetness_params_to_mat)
		_apply_wetness_to_material_targets()
		sync_dynamic_wet_exposure()

	func _push_shore_params() -> void:
		_push_world_mats(_apply_shore_params_to_mat)
		_deliver(_bound_crowds, _apply_crowd_shore_params)
		_deliver(_bound_actors, _apply_actor_shore_params)

	func _push_aerial_params() -> void:
		_push_world_mats(_apply_aerial_params_to_mat)

	func _apply_water_time_binding(water_time: float, off_y: float) -> void:
		_push_water_param("water_time", water_time)
		_deliver(_water_base_mats, Callable(), "", off_y)
