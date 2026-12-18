	var _water_by_body: Dictionary = {}
	var _water_shader: Shader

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
		var params: Dictionary = {} if bodies.is_empty() else ResolvedWater.new(bodies[index]).to_uniforms()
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
