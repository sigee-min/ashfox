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
		if _water_by_body.has(index):
			return _water_by_body[index]
		var bodies: Array = manifest.get("water", [])
		if bodies.is_empty():
			if _water_material is ShaderMaterial:
				_set_water_uniforms(_water_material, {"uWaterCausticOctaves": float(_tier.waterCausticOctaves)})
			return _water_material if _water_material != null else base
		if index < 0 or index >= bodies.size():
			return _body_material(0, base)
		var sm: ShaderMaterial = ShaderMaterial.new()
		if _water_material is ShaderMaterial:
			sm = _water_material.duplicate() as ShaderMaterial
		else:
			if _water_shader == null:
				_water_shader = Shader.new()
				_water_shader.code = WATER_SHADER
			sm.shader = _water_shader
		var params: Dictionary = _water_uniforms(ResolvedWater.new(bodies[index]))
		params.uWaterCausticOctaves = float(_tier.waterCausticOctaves)
		if base is BaseMaterial3D and base.normal_texture != null:
			params.ripple_map = base.normal_texture
			params.uHasRippleMap = 1.0
		_set_water_uniforms(sm, params)
		_water_by_body[index] = sm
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
		_water_mat_seen.clear()
		_water_base_mats.clear()
		_water_shader_mats.clear()
		for mi in _water_meshes:
			if is_instance_valid(mi):
				_bind_water_surfaces(mi)

	func _push_aerial_to_list(mats: Array[ShaderMaterial]) -> void:
		for i in range(mats.size() - 1, -1, -1):
			var sm: ShaderMaterial = mats[i]
			if sm == null or not is_instance_valid(sm):
				mats.remove_at(i)
				continue
			_apply_aerial_params_to_mat(sm)

	func _push_wetness_to_list(mats: Array[ShaderMaterial]) -> void:
		for i in range(mats.size() - 1, -1, -1):
			var sm: ShaderMaterial = mats[i]
			if sm == null or not is_instance_valid(sm):
				mats.remove_at(i)
				continue
			_apply_wetness_params_to_mat(sm)

	func _push_wetness_params() -> void:
		_push_wetness_to_list(_terrain_arr_mats)
		_push_wetness_to_list(_flora_mats)
		for crowd in _bound_crowds:
			if crowd != null and is_instance_valid(crowd.node):
				for mat in crowd.materials:
					_apply_crowd_wetness_params_to_mat(mat)
		if _water_material is ShaderMaterial:
			_apply_wetness_params_to_mat(_water_material as ShaderMaterial)
		_push_wetness_to_list(_water_shader_mats)

	func _push_aerial_params() -> void:
		_push_aerial_to_list(_terrain_arr_mats)
		_push_aerial_to_list(_flora_mats)
		if _water_material is ShaderMaterial:
			_apply_aerial_params_to_mat(_water_material as ShaderMaterial)
		_push_aerial_to_list(_water_shader_mats)
		_push_wetness_params()

	func _apply_water_time_binding(water_time: float, off_y: float) -> void:
		if _water_material is ShaderMaterial:
			_bind_water_clock(_water_material as ShaderMaterial, water_time)
		if _water_material is BaseMaterial3D:
			(_water_material as BaseMaterial3D).uv1_offset.y = off_y
			return
		for i in range(_water_shader_mats.size() - 1, -1, -1):
			var sm: ShaderMaterial = _water_shader_mats[i]
			if sm == null or not is_instance_valid(sm):
				_water_shader_mats.remove_at(i)
				continue
			_bind_water_clock(sm, water_time)
		for i in range(_water_base_mats.size() - 1, -1, -1):
			var bm: BaseMaterial3D = _water_base_mats[i]
			if bm == null or not is_instance_valid(bm):
				_water_base_mats.remove_at(i)
				continue
			bm.uv1_offset.y = off_y
