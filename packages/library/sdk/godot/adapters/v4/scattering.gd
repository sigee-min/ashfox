	var _volume: AmbientVolume
	var _volume_stack: Compositor

	func _detach_volume() -> void:
		if _volume == null:
			return
		var effects := _volume_stack.compositor_effects
		effects.erase(_volume)
		_volume_stack.compositor_effects = effects
		_volume.release()
		_volume = null
		_volume_stack = null

	func _update_volume() -> void:
		if _volume != null and (not is_instance_valid(_world_env) or _world_env.compositor != _volume_stack):
			_detach_volume()
		if _tier.volumetricScale <= 0 or not is_instance_valid(_world_env):
			return
		if _aerial_fog_density <= 0:
			if _volume != null:
				_volume.enabled = false
			return
		if _volume == null:
			if _world_env.compositor == null:
				_world_env.compositor = Compositor.new()
			_volume_stack = _world_env.compositor
			var effects := _volume_stack.compositor_effects
			_volume = AmbientVolume.new()
			effects.append(_volume)
			_volume_stack.compositor_effects = effects
		_volume.publish(_volume_data(), _tier.volumetricScale)
		_volume.enabled = true
