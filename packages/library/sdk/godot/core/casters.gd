	static func _point_activity(nearby: Array, budget: int) -> Dictionary:
		var active := {}
		var shadows := 0
		for source in nearby:
			var id := int(source.id)
			active[id] = shadows < budget and source.shadow and PointSchedule.renderable(source.data.radius)
			if active[id]:
				shadows += 1
		return active

	func _select_lights(focus: Vector3, frame: int, forward: Vector3) -> void:
		var nearby := _nearby(focus, forward, _outdoor_gain(), _tier.maxPointLights)
		var active := _point_activity(nearby, _tier.shadowedPointLights)
		for source in nearby:
			var id := int(source.id)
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
				_schedule.activate(id, lamp.global_position, lamp.omni_range, frame)
		for id in _lights.keys():
			if not active.has(id):
				_lights[id].queue_free()
				_lights.erase(id)
			elif not active[id]:
				_set_shadow_slot(id, -1)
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

	# The depth viewport shares the scene tree. Resolve the live skeleton from
	# the proxy's location so both instances use the same animated bones.
	func _caster_pose(source: MeshInstance3D, rig: Skeleton3D) -> Array[Transform3D]:
		var pose: Array[Transform3D] = []
		var skin := source.skin
		if skin == null:
			for bone in range(rig.get_bone_count()):
				pose.append(rig.get_bone_global_pose(bone) * rig.get_bone_global_rest(bone).affine_inverse())
			return pose
		for i in range(skin.get_bind_count()):
			var name := skin.get_bind_name(i)
			var bone := rig.find_bone(name) if not name.is_empty() else skin.get_bind_bone(i)
			if bone >= 0 and bone < rig.get_bone_count():
				pose.append(rig.get_bone_global_pose(bone) * skin.get_bind_pose(i))
		return pose

	func _sync_deformation(entry: Dictionary, source: MeshInstance3D, proxy: MeshInstance3D) -> bool:
		var rig := source.get_node_or_null(source.skeleton) as Skeleton3D
		var path := proxy.get_path_to(rig) if rig != null else NodePath()
		var changed := proxy.skin != source.skin or proxy.skeleton != path
		if changed:
			proxy.skin = source.skin
			proxy.skeleton = path
		if rig != null:
			var pose := _caster_pose(source, rig)
			if entry.get("pose") != pose:
				entry.pose = pose
				changed = true
		elif entry.erase("pose"):
			changed = true
		for i in range(source.get_blend_shape_count()):
			var weight := source.get_blend_shape_value(i)
			if proxy.get_blend_shape_value(i) != weight:
				proxy.set_blend_shape_value(i, weight)
				changed = true
		return changed

	func _sync_caster(entry: Dictionary, focus: Vector3, frame: int) -> void:
		var source: MeshInstance3D = entry.source
		if source.mesh == null:
			_drop_proxy(entry, frame)
			return
		var local_bounds := source.get_aabb()
		var bounds := source.global_transform * local_bounds
		var dist := focus.distance_to(bounds.get_center())
		var visible := source.is_visible_in_tree() and source.cast_shadow != GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		visible = visible and dist >= source.visibility_range_begin and (source.visibility_range_end <= 0 or dist < source.visibility_range_end)
		var proxy: MeshInstance3D = entry.proxy
		if not visible:
			_drop_proxy(entry, frame)
			return
		var created := proxy == null
		if created:
			proxy = MeshInstance3D.new()
			proxy.material_override = _depth_material
			_depth_root.add_child(proxy)
			entry.proxy = proxy
		var changed := created or proxy.global_transform != source.global_transform or proxy.mesh != source.mesh
		if proxy.mesh != source.mesh:
			proxy.mesh = source.mesh
		if not _sync_deformation(entry, source, proxy) and not changed:
			return
		if not created:
			_schedule.invalidate(entry.bounds, frame)
		proxy.global_transform = source.global_transform
		# Include the sweep beyond the rest AABB, even when only a bone moved.
		for deformation: Transform3D in entry.get("pose", []):
			bounds = bounds.merge(source.global_transform * deformation * local_bounds)
		entry.bounds = bounds
		_schedule.invalidate(bounds, frame)

	func _drop_proxy(entry: Dictionary, frame: int) -> void:
		if entry.proxy != null:
			_schedule.invalidate(entry.bounds, frame)
			entry.proxy.free()
			entry.proxy = null
			entry.erase("pose")
