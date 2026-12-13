	func _select_lights(focus: Vector3, frame: int) -> void:
		var nearby := _nearby(focus)
		var active := {}
		var shadows := 0
		for i in range(nearby.size()):
			var source: Dictionary = nearby[i]
			var id := int(source.id)
			active[id] = shadows < _tier.shadowedPointLights and source.data.get("shadow", true)
			if not _lights.has(id):
				var light := OmniLight3D.new()
				root.add_child(light)
				_lights[id] = light
			var lamp: OmniLight3D = _lights[id]
			lamp.global_position = source.position
			lamp.light_color = Color(source.data.color)
			lamp.light_energy = source.data.intensity * (_outdoor_gain() if source.outdoor else 1.0)
			lamp.omni_range = source.data.radius
			if active[id]:
				shadows += 1
				_schedule.activate(id, lamp.global_position, lamp.omni_range, frame)
		for id in _lights.keys():
			if not active.has(id):
				_lights[id].queue_free()
				_lights.erase(id)
			if not active.get(id, false):
				_schedule.cubes.erase(id)

	func _register_caster(mesh: MeshInstance3D) -> int:
		if _tier.shadowedPointLights == 0 or _bins.is_empty() or not mesh.mesh:
			return 0
		var id := mesh.get_instance_id()
		if not _casters.has(id):
			_casters[id] = {"source": mesh, "proxy": null}
		return id

	func _release_caster(id: int) -> void:
		if _casters.has(id):
			_drop_proxy(_casters[id], _point_frame)
			_casters.erase(id)

	func _sync_caster(entry: Dictionary, focus: Vector3, frame: int) -> void:
		var source: MeshInstance3D = entry.source
		var bounds := source.global_transform * source.get_aabb()
		var dist := focus.distance_to(bounds.get_center())
		var visible := source.is_visible_in_tree() and source.cast_shadow != GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		visible = visible and dist >= source.visibility_range_begin and (source.visibility_range_end <= 0 or dist < source.visibility_range_end)
		var proxy: MeshInstance3D = entry.proxy
		if not visible:
			_drop_proxy(entry, frame)
			return
		if proxy != null:
			if proxy.global_transform == source.global_transform and proxy.mesh == source.mesh:
				return
			_schedule.invalidate(entry.bounds, frame)
		else:
			proxy = MeshInstance3D.new()
			proxy.material_override = _depth_material
			_depth_root.add_child(proxy)
			entry.proxy = proxy
		proxy.mesh = source.mesh
		proxy.global_transform = source.global_transform
		entry.bounds = bounds
		_schedule.invalidate(bounds, frame)

	func _drop_proxy(entry: Dictionary, frame: int) -> void:
		if entry.proxy != null:
			_schedule.invalidate(entry.bounds, frame)
			entry.proxy.free()
			entry.proxy = null
