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

	func _has_geometry(mesh: GeometryInstance3D) -> bool:
		if mesh is MultiMeshInstance3D:
			return mesh.multimesh != null and mesh.multimesh.mesh != null
		return mesh is MeshInstance3D and mesh.mesh != null

	func _register_caster(mesh: GeometryInstance3D) -> int:
		if _tier.shadowedPointLights == 0 or _bins.is_empty() or not _has_geometry(mesh):
			return 0
		var id := mesh.get_instance_id()
		if not _casters.has(id):
			_casters[id] = {"source": mesh, "proxy": null}
		return id

	func _release_caster(id: int) -> void:
		if _casters.has(id):
			_drop_proxy(_casters[id], _point_frame)
			_casters.erase(id)

	func _caster_pose(skin: Skin, rig: Skeleton3D, i: int) -> Transform3D:
		if skin == null:
			return rig.get_bone_global_pose(i) * rig.get_bone_global_rest(i).affine_inverse()
		var name := skin.get_bind_name(i)
		var bone := rig.find_bone(name) if not name.is_empty() else skin.get_bind_bone(i)
		if bone >= 0 and bone < rig.get_bone_count():
			return rig.get_bone_global_pose(bone) * skin.get_bind_pose(i)
		return Transform3D.IDENTITY

	func _hits_cube(bounds: AABB) -> bool:
		for id in _schedule.cubes:
			var cube: Dictionary = _schedule.cubes[id]
			if PointSchedule.face_mask(cube.position, cube.radius, bounds) != 0:
				return true
		return false

	# A rest box alone cannot exclude an animated caster. Bound the live
	# skin without materializing a pose array or touching a depth proxy.
	func _in_reach(source: GeometryInstance3D, local_bounds: AABB, bounds: AABB) -> bool:
		if _hits_cube(bounds):
			return true
		if not source is MeshInstance3D:
			return false
		var rig := source.get_node_or_null(source.skeleton) as Skeleton3D
		if rig == null:
			return false
		var skin: Skin = source.skin
		var xf := source.global_transform
		for i in range(skin.get_bind_count() if skin else rig.get_bone_count()):
			bounds = bounds.merge(xf * _caster_pose(skin, rig, i) * local_bounds)
		return _hits_cube(bounds)

	func _sync_deformation(entry: Dictionary, source: MeshInstance3D, proxy: MeshInstance3D) -> bool:
		var rig := source.get_node_or_null(source.skeleton) as Skeleton3D
		var path := proxy.get_path_to(rig) if rig != null else NodePath()
		var changed := proxy.skin != source.skin or proxy.skeleton != path
		if changed:
			proxy.skin = source.skin
			proxy.skeleton = path
		if rig != null:
			var pose: Array[Transform3D] = []
			var skin := source.skin
			for i in range(skin.get_bind_count() if skin else rig.get_bone_count()):
				pose.append(_caster_pose(skin, rig, i))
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

	func _consider_caster(entry: Dictionary, focus: Vector3, frame: int) -> void:
		var source: GeometryInstance3D = entry.source
		if not _has_geometry(source) or not source.is_visible_in_tree() or source.cast_shadow == GeometryInstance3D.SHADOW_CASTING_SETTING_OFF:
			_drop_proxy(entry, frame)
			return
		var local_bounds := source.get_aabb()
		if source.custom_aabb != AABB():
			local_bounds = source.custom_aabb if source is MultiMeshInstance3D else local_bounds.merge(source.custom_aabb)
		var bounds := source.global_transform * local_bounds
		var dist := focus.distance_to(bounds.get_center())
		var visible := dist >= source.visibility_range_begin and (source.visibility_range_end <= 0 or dist < source.visibility_range_end)
		if not visible or not _in_reach(source, local_bounds, bounds):
			_drop_proxy(entry, frame)
		elif source is MultiMeshInstance3D:
			_sync_batch(entry, source, bounds, frame)
		else:
			_sync_caster(entry, local_bounds, bounds, frame)

	func _sync_batch(entry: Dictionary, source: MultiMeshInstance3D, bounds: AABB, frame: int) -> void:
		var proxy: MultiMeshInstance3D = entry.proxy
		if proxy == null:
			proxy = MultiMeshInstance3D.new()
			proxy.material_override = _depth_material
			_depth_root.add_child(proxy)
			entry.proxy = proxy
		elif proxy.multimesh == source.multimesh and proxy.global_transform == source.global_transform and entry.bounds == bounds:
			return
		else:
			_schedule.invalidate(entry.bounds, frame)
		proxy.multimesh = source.multimesh
		proxy.custom_aabb = source.custom_aabb
		proxy.global_transform = source.global_transform
		entry.bounds = bounds
		_schedule.invalidate(bounds, frame)

	class ScissorMaterial extends ShaderMaterial:
		# Keep the paired depth variant when actor isolation duplicates the material.
		@export_storage var depth: ShaderMaterial

	static func _is_scissor(bm: BaseMaterial3D) -> bool:
		return bm.transparency == BaseMaterial3D.TRANSPARENCY_ALPHA_SCISSOR

	static func _build_scissor_depth(bm: BaseMaterial3D) -> ShaderMaterial:
		var depth := ShaderMaterial.new()
		depth.shader = Shader.new()
		depth.shader.code = _actor_sampler("#define ACTOR_SCISSOR\n" + POINT_DEPTH, bm)
		_bind_actor_coverage(depth, bm)
		return depth

	func _surface_depth(mat: Material) -> ShaderMaterial:
		if mat is ScissorMaterial:
			return mat.depth
		if mat is BaseMaterial3D and _is_scissor(mat):
			return _build_scissor_depth(mat)
		return _depth_material

	func _bind_depth_surfaces(source: MeshInstance3D, proxy: MeshInstance3D) -> void:
		if source.material_override != null:
			proxy.material_override = _surface_depth(source.material_override)
			return
		proxy.material_override = null
		for surface in range(source.mesh.get_surface_count()):
			var mat := source.get_active_material(surface)
			proxy.set_surface_override_material(surface, _surface_depth(mat))

	func _sync_caster(entry: Dictionary, local_bounds: AABB, bounds: AABB, frame: int) -> void:
		var source: MeshInstance3D = entry.source
		var proxy: MeshInstance3D = entry.proxy
		var created := proxy == null
		if created:
			proxy = MeshInstance3D.new()
			_depth_root.add_child(proxy)
			entry.proxy = proxy
		var changed := created or proxy.global_transform != source.global_transform or proxy.mesh != source.mesh
		if proxy.mesh != source.mesh:
			proxy.mesh = source.mesh
			_bind_depth_surfaces(source, proxy)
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
