	# Native omni shadows refresh whole cubes. Independent UPDATE_ONCE viewports
	# keep the submitted work bounded by the shared dirty-face schedule.
	var _depth_world: World3D
	var _depth_root: Node3D
	var _depth_material: ShaderMaterial

# @ashfox:point_lights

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

	func _release_depth_world() -> void:
		_depth_world = null
		_depth_material = null

	func _face_texture(id: int, face: int) -> Texture2D:
		return _faces[id][face].get_texture()

	func _release_actor_variant(entry: Dictionary) -> void:
		var mat := entry.get("material") as ShaderMaterial
		if mat != null and _receivers.erase(mat):
			mat.set_shader_parameter("point_sources", null)
			mat.set_shader_parameter("point_faces", null)

	func _bind_point_material(mat: ShaderMaterial) -> void:
		if _last_sources.is_empty():
			return
		mat.set_shader_parameter("point_sources", _last_sources)
		mat.set_shader_parameter("point_faces", _last_faces)
