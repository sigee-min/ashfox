	# Native omni shadows refresh whole cubes. Independent UPDATE_ONCE viewports
	# keep the submitted work bounded by the shared dirty-face schedule.
	var _schedule := PointSchedule.new()
	var _bins := {}
	var _lights := {}
	var _faces := {}
	var _casters := {}
	var _point_frame := 0
	var _receivers := {}
	var _depth_world: World3D
	var _depth_root: Node3D
	var _depth_material: ShaderMaterial
	const BIN_M := 84.0

# @ashfox:point_rank

# @ashfox:casters

	func _ensure_depth_world() -> void:
		if _depth_world != null:
			return
		_depth_world = World3D.new()
		var env := Environment.new()
		env.background_mode = Environment.BG_COLOR
		env.background_color = Color.BLACK
		env.tonemap_mode = Environment.TONE_MAPPER_LINEAR
		_depth_world.environment = env
		_depth_material = ShaderMaterial.new()
		_depth_material.shader = Shader.new()
		_depth_material.shader.code = POINT_DEPTH
		var owner := SubViewport.new()
		owner.world_3d = _depth_world
		owner.render_target_update_mode = SubViewport.UPDATE_DISABLED
		root.add_child(owner)
		_depth_root = Node3D.new()
		owner.add_child(_depth_root)

	func _submit_face(job: Dictionary) -> bool:
		var id := int(job.light)
		var face := int(job.face)
		var cube: Dictionary = _schedule.cubes[id]
		if cube.radius <= FACE_NEAR:
			return false
		if not _faces.has(id):
			_faces[id] = {}
		if not _faces[id].has(face):
			var target := SubViewport.new()
			target.world_3d = _depth_world
			target.size = Vector2i(FACE_SIZE, FACE_SIZE)
			target.positional_shadow_atlas_size = 0
			var camera := Camera3D.new()
			camera.fov = 90
			camera.near = FACE_NEAR
			target.add_child(camera)
			root.add_child(target)
			_faces[id][face] = target
		var vp: SubViewport = _faces[id][face]
		var cam := vp.get_child(0) as Camera3D
		var dir: Vector3 = [Vector3.RIGHT, Vector3.LEFT, Vector3.UP, Vector3.DOWN, Vector3.BACK, Vector3.FORWARD][face]
		var up := Vector3.FORWARD if absf(dir.y) > 0 else Vector3.UP
		cam.far = cube.radius
		cam.look_at_from_position(cube.position, cube.position + dir, up)
		vp.render_target_update_mode = SubViewport.UPDATE_ONCE
		return true

	func update_point_lights(focus: Vector3, frame: int) -> void:
		if _disposed or _bins.is_empty() or not root.is_inside_tree():
			return
		_point_frame = frame
		var had_cubes := not _schedule.cubes.is_empty()
		_select_lights(focus, frame)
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
					_sync_caster(entry, focus, frame)
			for job in _schedule.plan(frame, _tier.pointShadowFacesPerFrame):
				if _submit_face(job):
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
		_depth_world = null
		_depth_material = null

	var _last_sources := PackedVector4Array()
	var _last_faces: Array[Texture2D] = []

	func _bind_faces(frame: int) -> void:
		var sources := PackedVector4Array()
		sources.resize(MAX_SHADOW_LIGHTS)
		var textures: Array[Texture2D] = []
		textures.resize(MAX_SHADOW_LIGHTS * FACE_COUNT)
		var slot := 0
		for id in _schedule.cubes:
			var fade := _schedule.fade(id, frame)
			if fade <= 0:
				continue
			var pos: Vector3 = _schedule.cubes[id].position
			sources[slot] = Vector4(pos.x, pos.y, pos.z, fade)
			for face in range(FACE_COUNT):
				textures[slot * FACE_COUNT + face] = _faces[id][face].get_texture()
			slot += 1
		if sources == _last_sources and textures == _last_faces:
			return
		_last_sources = sources
		_last_faces = textures
		for mat in _receivers:
			_bind_point_material(mat)

	func _release_actor_variant(entry: Dictionary) -> void:
		var mat := entry.get("material") as ShaderMaterial
		if mat != null and _receivers.erase(mat):
			mat.set_shader_parameter("point_sources", null)
			mat.set_shader_parameter("point_faces", null)

	func _track_point_receiver(mat: ShaderMaterial) -> void:
		if not _receivers.has(mat):
			_receivers[mat] = true
			_bind_point_material(mat)

	func _bind_point_material(mat: ShaderMaterial) -> void:
		if _last_sources.is_empty():
			return
		mat.set_shader_parameter("point_sources", _last_sources)
		mat.set_shader_parameter("point_faces", _last_faces)
