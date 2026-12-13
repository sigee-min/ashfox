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
		_apply_atmosphere_stage()
		return true

	func apply_glb_camera(glb: PackedByteArray, subject: Node3D = null) -> bool:
		var parsed: Dictionary = AshfoxWorldBatch._parse_glb_chunks(glb)
		var extras: Variant = parsed.get("doc", {}).get("extras")
		if not extras is Dictionary or not extras.get("ashfox") is Dictionary:
			return false
		var record: Variant = extras.ashfox.get("camera")
		return record is Dictionary and set_camera(record, subject)

	func set_quality(quality: String) -> bool:
		if _disposed or not LOOK_QUALITY_TIERS.has(quality):
			return false
		_tier = LOOK_QUALITY_TIERS[quality]
		if _tier.volumetricScale <= 0:
			_detach_volume()
		if _ambience != null:
			_ambience.set_budget(_tier)
		if not _look.is_empty():
			configure_world_atmosphere(_sun_light, _world_env)
		return true

	func _bind_camera_post(env: Environment) -> void:
		if _camera_effect == null:
			_camera_effect = CameraPost.new()
			if _world_env.compositor == null:
				_world_env.compositor = Compositor.new()
			var effects: Array[CompositorEffect] = _world_env.compositor.compositor_effects
			effects.append(_camera_effect)
			_world_env.compositor.compositor_effects = effects
		env.tonemap_exposure = 1.0

	func _restore_lens() -> void:
		if is_instance_valid(_camera_node):
			_camera_node.attributes = _original_attributes
			_camera_node.fov = _original_fov
		_camera_node = null
		_original_attributes = null

	func _detach_camera() -> void:
		_restore_lens()
		if _camera_effect == null:
			return
		if is_instance_valid(_world_env) and _world_env.compositor != null:
			var effects: Array[CompositorEffect] = _world_env.compositor.compositor_effects
			effects.erase(_camera_effect)
			_world_env.compositor.compositor_effects = effects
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
		if _camera_effect == null:
			return
		var camera: Camera3D = candidate if candidate is Camera3D else root.get_viewport().get_camera_3d()
		if camera == null:
			return
		if _camera_node != camera:
			_restore_lens()
			_camera_node = camera
			_original_attributes = camera.attributes
			_original_fov = camera.fov
			var attributes: CameraAttributesPractical = CameraAttributesPractical.new()
			attributes.auto_exposure_enabled = false
			attributes.dof_blur_near_enabled = false
			attributes.dof_blur_far_enabled = false
			camera.attributes = attributes
			_camera_effect.reset_history()
		camera.fov = _camera_intent.fov
		_camera_effect.configure(_camera_intent, _tier, _focus_uv(camera), dt, camera)
