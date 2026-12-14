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

	func _body_material(index: int, base: Material) -> Material:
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

	# Compact in place while delivering a whole batch or a direct uniform write.
	static func _deliver(items: Array, batch: Callable, param: String = "", value: Variant = null) -> void:
		var grouped := not batch.is_null()
		var kept := 0
		for i in range(items.size()):
			var item = items[i]
			if not is_instance_valid(item) or (item is CrowdHandle and not is_instance_valid(item.node)):
				continue
			if kept != i:
				items[kept] = item
			kept += 1
			if grouped:
				batch.call(item)
			elif item is BaseMaterial3D:
				item.uv1_offset.y = value
			else:
				item.set_shader_parameter(param, value)
		if kept != items.size():
			items.resize(kept)

	func _push_wetness_params() -> void:
		for mats in [_terrain_arr_mats, _flora_mats, _water_shader_mats]:
			_deliver(mats, _apply_wetness_params_to_mat)
		sync_dynamic_wet_exposure()

	func _push_aerial_params() -> void:
		for mats in [_terrain_arr_mats, _flora_mats, _water_shader_mats]:
			_deliver(mats, _apply_aerial_params_to_mat)

	func _apply_water_time_binding(water_time: float, off_y: float) -> void:
		_push_water_param("water_time", water_time)
		_deliver(_water_base_mats, Callable(), "", off_y)
