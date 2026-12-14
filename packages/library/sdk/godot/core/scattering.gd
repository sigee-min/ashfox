	func _volume_data() -> PackedFloat32Array:
		var data := PackedFloat32Array()
		data.resize(36)
		data[35] = manifest.get("seaLevel", 0.0)
		var sun := Vector3.UP
		var power := Color.BLACK
		var energy := 0.0
		if is_instance_valid(_sun_light):
			sun = _sun_light.global_basis.z.normalized()
			energy = _sun_light.light_energy
			power = _sun_light.light_color.srgb_to_linear() * energy
		data.append_array(PackedFloat32Array([sun.x,sun.y,sun.z,0, power.r,power.g,power.b,energy,
			_aerial_fog_density * VOLUME_DENSITY, _look.fogHeightFalloff, VOLUME_PHASE, 0,
			_tier.csmMaxFar, _tier.volumetricSteps, 0, 0]))
		_append_halos(data)
		return data

	func _append_halos(data: PackedFloat32Array) -> void:
		var camera := root.get_viewport().get_camera_3d()
		var planes: Array = camera.get_frustum() if camera != null else []
		var ranked := []
		for lamp in _lights.values():
			var pos: Vector3 = lamp.global_position
			var radius := minf(HALO_RADIUS, lamp.omni_range)
			if radius <= 0 or lamp.light_energy <= 0:
				continue
			var power: Color = lamp.light_color.srgb_to_linear() * lamp.light_energy
			var coverage := radius * radius
			if camera != null:
				if not _halo_visible(planes, pos, radius):
					continue
				if camera.projection != Camera3D.PROJECTION_ORTHOGONAL:
					coverage = minf(1, coverage / maxf(0.000001, camera.global_position.distance_squared_to(pos)))
			ranked.append({"score":coverage * power.get_luminance(), "sphere":[pos.x,pos.y,pos.z,radius,power.r,power.g,power.b,0]})
		ranked.sort_custom(func(a,b): return a.score > b.score)
		var count := mini(_tier.haloLightsMax, ranked.size())
		data[50] = count
		for i in range(count):
			# Pack density in radiance.a before the render thread transforms xyz to view space.
			var sphere: Array = ranked[i].sphere
			var height := maxf(sphere[1] - data[35], 0.0)
			sphere[7] = data[44] * exp(-height * data[45])
			data.append_array(PackedFloat32Array(sphere))

	static func _halo_visible(planes: Array, pos: Vector3, radius: float) -> bool:
		for plane in planes:
			if plane.distance_to(pos) > radius:
				return false
		return true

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
		var data := _volume_data() if _aerial_fog_density > 0 else PackedFloat32Array()
		if not AmbientVolume.has_light(data):
			if _volume != null and _volume.enabled:
				_volume.suspend()
			return
		if _volume == null:
			if _post_compositor != _world_env.compositor:
				_attach_post()
			_volume_stack = _world_env.compositor
			var effects := _volume_stack.compositor_effects
			_volume = AmbientVolume.new()
			effects.append(_volume)
			_volume_stack.compositor_effects = effects
		data.resize(52 + HALO_CAP * 8)
		_volume.publish(data, _tier.volumetricScale)
		_volume.enabled = true
