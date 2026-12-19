	var _schedule := PointSchedule.new()
	var _bins := {}
	var _lights := {}
	var _faces := {}
	var _casters := {}
	var _point_frame := 0
	var _receivers := {}

	func update_point_lights(focus: Vector3, frame: int, forward: Vector3 = Vector3.ZERO) -> void:
		if _disposed or _bins.is_empty() or not root.is_inside_tree():
			return
		_point_frame = frame
		var had_cubes := not _schedule.cubes.is_empty()
		_select_lights(focus, frame, forward)
		if had_cubes and _schedule.cubes.is_empty():
			for entry in _casters.values():
				_drop_proxy(entry, frame)
		for id in _faces.keys():
			if not _schedule.cubes.has(id):
				for vp in _faces[id].values():
					vp.queue_free()
				_faces.erase(id)
		if not _schedule.cubes.is_empty():
			_ensure_depth_world()
			for id in _casters.keys():
				var entry: Dictionary = _casters[id]
				if not is_instance_valid(entry.source) or not entry.source.is_inside_tree():
					_release_caster(id)
				else:
					_consider_caster(entry, focus, frame)
			for job in _schedule.plan(frame, _tier.pointShadowFacesPerFrame):
				_submit_face(job)
				_schedule.complete(job, frame)
		_bind_faces(frame)

	func _dispose_points() -> void:
		_last_sources.clear()
		_last_faces.clear()
		_faces.clear()
		_lights.clear()
		_casters.clear()
		_receivers.clear()
		_bins.clear()
		_schedule.cubes.clear()
		_release_depth_world()

	var _last_sources := PackedVector4Array()
	var _last_faces: Array[Texture2D] = []

	# Forward+ doubles light_specular for SPECULAR_AMOUNT. Reserve the next
	# float32 values above its default for ready slots, decoded by point_slot.
	func _set_shadow_slot(id: int, slot: int) -> void:
		var lamp: OmniLight3D = _lights[id]
		var amount := 1.0 + float(slot + 1) / (1 << 23)
		if lamp.light_specular != amount * 0.5:
			lamp.light_specular = amount * 0.5

	func _bind_faces(frame: int) -> void:
		var sources := PackedVector4Array()
		sources.resize(MAX_SHADOW_LIGHTS)
		var textures: Array[Texture2D] = []
		textures.resize(MAX_SHADOW_LIGHTS * FACE_COUNT)
		var slot := 0
		for id in _schedule.cubes:
			var fade := _schedule.fade(id, frame)
			_set_shadow_slot(id, slot if fade > 0 else -1)
			if fade <= 0:
				continue
			var pos: Vector3 = _schedule.cubes[id].position
			sources[slot] = Vector4(pos.x, pos.y, pos.z, fade)
			for face in range(FACE_COUNT):
				textures[slot * FACE_COUNT + face] = _face_texture(id, face)
			slot += 1
		if sources == _last_sources and textures == _last_faces:
			return
		_last_sources = sources
		_last_faces = textures
		if _last_sources.is_empty():
			return
		for mat in _receivers:
			mat.set_shader_parameter("point_sources", _last_sources)
			mat.set_shader_parameter("point_faces", _last_faces)

	func _track_point_receiver(mat: ShaderMaterial) -> void:
		if not _receivers.has(mat):
			_receivers[mat] = true
			if not _last_sources.is_empty():
				mat.set_shader_parameter("point_sources", _last_sources)
				mat.set_shader_parameter("point_faces", _last_faces)
