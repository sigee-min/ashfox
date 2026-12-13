	var _camera_intent: Dictionary = {}
	var _camera_effect: CameraPost
	var _camera_subject: Node3D
	var _camera_node: Camera3D
	var _original_attributes: CameraAttributes
	var _original_fov: float
	var _ambience: AmbiencePlayer

	func set_camera(record: Dictionary, subject: Node3D = null) -> bool:
		if _disposed:
			return false
		var err: String = AshfoxWorldWire.camera_error(record)
		if err != "":
			push_error(err)
			return false
		_camera_intent = record.duplicate(true)
		_camera_subject = subject
		if _camera_effect != null:
			_camera_effect.reset_history()
		if is_instance_valid(_world_env) and (_camera_effect == null or _post_compositor != _world_env.compositor):
			_attach_post()
		return true

	func apply_glb_camera(glb: PackedByteArray, subject: Node3D = null) -> bool:
		var parsed: Dictionary = AshfoxWorldBatch._parse_glb_chunks(glb)
		var extras: Variant = parsed.get("doc", {}).get("extras")
		if not extras is Dictionary or not extras.get("ashfox") is Dictionary:
			return false
		var record: Variant = extras.ashfox.get("camera")
		return record is Dictionary and set_camera(record, subject)

	var _post_compositor: Compositor
	var _original_compositor: Compositor
	var _grade_effect: CompositorEffect

	func _detach_post() -> void:
		if _post_compositor == null:
			return
		var effects := _post_compositor.compositor_effects
		if _camera_effect != null:
			effects.erase(_camera_effect)
		effects.erase(_grade_effect)
		_post_compositor.compositor_effects = effects
		if is_instance_valid(_world_env) and _world_env.compositor == _post_compositor:
			var unchanged := effects == _original_compositor.compositor_effects if _original_compositor != null else effects.is_empty()
			if unchanged:
				_world_env.compositor = _original_compositor
		_grade_effect = null
		_post_compositor = null
		_original_compositor = null

	func _attach_post() -> void:
		if not is_instance_valid(_world_env):
			return
		if _post_compositor == null or _post_compositor != _world_env.compositor:
			_detach_post()
			_original_compositor = _world_env.compositor
			_post_compositor = Compositor.new()
			if _original_compositor != null:
				_post_compositor.compositor_effects = _original_compositor.compositor_effects.duplicate()
			_world_env.compositor = _post_compositor
		var previous_grade := _grade_effect
		var effects := _post_compositor.compositor_effects
		var index := effects.find(previous_grade) if previous_grade != null else -1
		_grade_effect = WorldGrade.new(_grade_parameters())
		(_grade_effect as WorldGrade).camera = _camera_effect
		var add_camera := _camera_effect != null and not effects.has(_camera_effect)
		if index >= 0:
			effects[index] = _grade_effect
			if add_camera:
				effects.insert(index, _camera_effect)
		else:
			if add_camera:
				effects.append(_camera_effect)
			effects.append(_grade_effect)
		_post_compositor.compositor_effects = effects

	func _restore_lens() -> void:
		if is_instance_valid(_camera_node):
			_camera_node.attributes = _original_attributes
			_camera_node.fov = _original_fov
		_camera_node = null
		_original_attributes = null

	func _detach_camera() -> void:
		_detach_post()
		if _camera_effect != null:
			if is_instance_valid(_camera_node):
				_camera_node.attributes = _original_attributes
			_camera_effect.dispose()
			_camera_effect = null

	func _focus_uv(camera: Camera3D) -> Vector2:
		if _camera_intent.focus == "auto_center":
			return Vector2(0.5, 0.5)
		if _camera_intent.focus == "subject" and is_instance_valid(_camera_subject):
			var target: Vector3 = _camera_subject.global_position
			if not camera.is_position_behind(target):
				var uv: Vector2 = camera.unproject_position(target) / camera.get_viewport().get_visible_rect().size
				if uv == uv.clamp(Vector2.ZERO, Vector2.ONE):
					return uv
		return Vector2(-1, -1)

	func _update_view(dt: float, point: Vector3, candidate: Variant) -> void:
		if _disposed or not root.is_inside_tree() or not is_finite(dt) or dt < 0:
			return
		if _tier.volumetricScale <= 0:
			_detach_volume()
		if _ambience != null:
			_ambience.update(self, point, dt)
		if _camera_intent.is_empty():
			return
		var camera: Camera3D = candidate if candidate is Camera3D else root.get_viewport().get_camera_3d()
		if camera == null:
			return
		var changed := _camera_node != camera
		if changed:
			_restore_lens()
			_camera_node = camera
			_original_attributes = camera.attributes
			_original_fov = camera.fov
		camera.fov = _camera_intent.fov
		if not is_instance_valid(_world_env):
			return
		var create_post := _camera_effect == null
		if create_post:
			_camera_effect = CameraPost.new()
		if create_post or _post_compositor != _world_env.compositor:
			_attach_post()
		if changed or create_post:
			var attributes: CameraAttributesPractical = CameraAttributesPractical.new()
			attributes.auto_exposure_enabled = false
			attributes.dof_blur_near_enabled = false
			attributes.dof_blur_far_enabled = false
			camera.attributes = attributes
			_camera_effect.reset_history()
		_camera_effect.configure(_camera_intent, _tier, _focus_uv(camera), dt, camera)
