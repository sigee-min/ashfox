	var _tier: Dictionary
	var _look: Dictionary
	var _anchor: Dictionary
	var _stage_scale: float
	var _block_gain: float

	func _initialize_look(quality: String) -> void:
		_tier = LOOK_QUALITY_TIERS[quality]
		_look = manifest.get("atmosphere", {})
		_camera_intent = manifest.get("cameraSpawn", {}).get("camera", {}).duplicate(true)
		_apply_atmosphere_stage()

	func configure_world_atmosphere(sun_light: DirectionalLight3D = null, world_env: WorldEnvironment = null, sky_shader: Shader = null) -> void:
		if _look.is_empty():
			push_error("Supply a world atmosphere or apply_glb_look first")
			return
		_sun_light = sun_light
		if _world_env != world_env:
			_detach_ssr()
			_detach_volume()
			_detach_camera()
			if _underwater_mix > 0 and _world_env != null and _world_env.environment != null:
				_bind_fog(_world_env.environment, 0.0)
		_world_env = world_env
		_configure_sky(sky_shader)
		_attach_post()
		_apply_atmosphere_stage()

	func set_quality(quality: String) -> bool:
		if _disposed or not LOOK_QUALITY_TIERS.has(quality):
			return false
		if _tier == LOOK_QUALITY_TIERS[quality]:
			return true
		_detach_ssr()
		_tier = LOOK_QUALITY_TIERS[quality]
		_push_water_param("uWaterCausticOctaves", float(_tier.waterCausticOctaves))
		for sm in _terrain_arr_mats:
			if is_instance_valid(sm):
				_surface_quality(sm)
		for sm in _baked_materials.values():
			_surface_quality(sm)
		if _tier.volumetricScale <= 0:
			_detach_volume()
		if _ambience != null:
			_ambience.set_budget(_tier)
		if not _look.is_empty():
			configure_world_atmosphere(_sun_light, _world_env)
		_sync_ambient_quality()
		return true

	func quality_budget() -> Dictionary:
		return _tier.duplicate(true)

	# An explicit standalone GLB selection must never change a streamed world's look by accident.
	func apply_glb_look(glb: PackedByteArray) -> bool:
		if _disposed:
			return false
		var ashfox: Variant = AshfoxWorldBatch._glb_ashfox(glb)
		if not ashfox is Dictionary:
			push_error("GLB requires extras.ashfox.look")
			return false
		var value = ashfox.get("look")
		var err := AshfoxWorldWire.look_error(value, true)
		if err != "":
			push_error(err)
			return false
		_look = {
			"sunKeyRgb": value.sun.keyRgb, "skyBounceRgb": value.bounce.skyRgb,
			"groundBounceRgb": value.bounce.groundRgb, "fogHeightFalloff": value.fog.heightFalloff,
			"alpenglow": value.sky.alpenglow, "mieHalo": value.sky.mieHalo,
			"clouds": value.clouds, "grade": value.grade, "bloom": value.bloom,
			"blockLightRgb": value.blockLightRgb, "nightEmissiveGain": value.nightEmissiveGain,
			"exposureEv": value.exposureEv
		}
		if value.has("valleyMist"):
			_look.valleyMist = value.valleyMist
		active_time_stage = value.anchorStage
		_anchor = {
			"stage": active_time_stage, "ambientRgb": value.bounce.ambientRgb,
			"sunElevationDeg": value.sun.elevationDeg, "sunAzimuthDeg": value.sun.azimuthDeg,
			"skyColor": _rgb8(value.sky.zenithRgb), "horizonColor": _rgb8(value.sky.horizonRgb),
			"fogColor": value.fog.color, "fogDensity": value.fog.density
		}
		_attach_post()
		_apply_atmosphere_stage()
		return true

	static func _rgb8(rgb: Array) -> Color:
		return Color8(int(rgb[0]), int(rgb[1]), int(rgb[2]))

	static func _linear_rgb(rgb: Array) -> Color:
		return Color(rgb[0], rgb[1], rgb[2])

	func _grade_parameters() -> PackedByteArray:
		# WorldGrade uses the per-view camera gain when attached, otherwise this EV.
		var ev: float = 0.0
		if _camera_effect == null:
			ev = float(_look.exposureEv)
			if _anchor.is_empty() and not _camera_intent.is_empty():
				ev = float(_camera_intent.exposure.targetEv)
		var grade: Dictionary = _look.grade
		var cool: Array = grade.coolRgb
		var warm: Array = grade.warmRgb
		return PackedFloat32Array([
			cool[0], cool[1], cool[2], grade.contrast,
			warm[0], warm[1], warm[2], grade.saturation,
			ev, _look.bloom.threshold, _look.bloom.intensity, _tier.bloomMips
		]).to_byte_array()

	func _resolve_active_stage() -> Dictionary:
		if not _anchor.is_empty() and active_time_stage == _anchor.stage:
			return _anchor
		for stage in manifest.get("worldState", {}).get("timeStages", []):
			if stage.stage == active_time_stage:
				return stage
		return {}

	static func _direction(az: float, elevation: float) -> Vector3:
		var el := deg_to_rad(elevation)
		return Vector3(sin(az) * cos(el), sin(el), cos(az) * cos(el))

	func _resolve_sun(stage: Dictionary) -> Dictionary:
		var t := WORLD_ATMO_TUNING
		var elevation := float(stage.get("sunElevationDeg", _look.get("sunElevationDeg")))
		var az := deg_to_rad(float(stage.get("sunAzimuthDeg", _look.get("sunAzimuthDeg"))))
		var light_el := elevation if elevation >= 0 else maxf(18, 10 - elevation)
		var day := clampf((elevation + 6) / 24, 0, 1)
		var night := active_time_stage == "night"
		var key := _linear_rgb(_look.sunKeyRgb)
		var peak := maxf(key.v, 0.0001)
		var tint := Color(key.r / peak, key.g / peak, key.b / peak).linear_to_srgb()
		var warmth := 1.0 - clampf((light_el - 12) / 42, 0, 1)
		tint = Color(t.sunNightHex).lerp(tint.lerp(Color(t.sunWarmHex), warmth * t.sunWarmMix), day)
		if 1 - day > t.nightKeyTintThreshold:
			tint = tint.lerp(Color(t.nightSkyFillHex), (1 - day) * t.nightKeyTintMix)
		var twilight := 0.0 if night else 1 - day
		var fill := float(t.nightFillRatio) if night else 1.0
		var energy := (lerpf(maxf(t.sunNightMin, t.sunNightBase * peak / t.refSunKeyMax), peak * t.sunKeyScale, day) + float(t.twilightKeyBoost) * twilight) * fill
		_stage_scale = clampf(energy / maxf(peak * t.sunKeyScale, t.sunNightMin), 0, 1)
		var stage_gain := 1.0 if night else (float(t.emissiveGoldenHourGain) if active_time_stage == "golden_hour" else (float(t.emissiveDawnGain) if active_time_stage == "dawn" else 0.0))
		_block_gain = float(_look.nightEmissiveGain) * stage_gain
		_aerial_sun_dir = _direction(az, elevation)
		_aerial_sun_color = tint * (t.skyNightSunScale + (1.0 - t.skyNightSunScale) * day)
		return {"direction": _direction(az, light_el), "energy": energy, "color": tint, "day": day, "fill": fill, "twilight": twilight}

	func _resolve_fill(stage: Dictionary, sun: Dictionary) -> Dictionary:
		var t := WORLD_ATMO_TUNING
		var day := float(sun.day)
		var ambient := _linear_rgb(stage.get("ambientRgb", t.fallbackAmbientRgb))
		var sky := _linear_rgb(_look.skyBounceRgb).linear_to_srgb()
		sky = _aerial_sky_color.lerp(sky, t.hemiSkyBounceMix).lerp(Color.WHITE, t.hemiSkyMixWhite)
		sky = sky.lerp(ambient.linear_to_srgb(), day * t.hemiDayAmbientMix)
		sky = sky.lerp(Color(t.nightSkyFillHex), (1 - day) * t.nightHemiSkyMix)
		var ground := _rgb8(_look.groundBounceRgb).lerp(_aerial_fog_color, t.hemiGroundFogMix)
		var warm := Color(t.hemiGroundWarmHex).lerp(Color.WHITE, t.hemiGroundWarmWhiteMix)
		ground = ground.lerp(Color(t.hemiGroundCoolHex).lerp(warm, day), day * t.hemiGroundDayMix)
		ground = ground.lerp(Color(t.nightBounceFillHex), (1 - day) * t.nightHemiBounceMix)
		var boost := float(t.nightHemiBoost if active_time_stage == "night" else t.twilightHemiBoost)
		var energy := (1 + float(t.hemiDayBoost) * day + boost * (1 - day)) * float(sun.fill)
		return {"sky": sky, "ground": ground, "energy": energy * ambient.get_luminance()}

	func _push_sky_params(fill: Dictionary) -> void:
		_push_sky_param("zenith_color", _aerial_sky_color)
		_push_sky_param("horizon_color", _aerial_horizon_color)
		_push_sky_param("haze_color", _aerial_fog_color)
		_push_sky_param("ground_color", fill.ground)
		_push_sky_param("sun_dir", _aerial_sun_dir)
		_push_sky_param("sun_color", _aerial_sun_color)
		_push_sky_param("cloud_cover", _look.clouds.coverage)
		_push_sky_param("cloud_altitude", _look.clouds.altitude)
		_push_sky_param("cloud_layers", _tier.cloudLayers)
		_push_sky_param("mie_halo", _look.mieHalo)
		_push_sky_param("alpenglow", _look.alpenglow)

	func _apply_atmosphere_stage() -> void:
		if _look.is_empty() or _disposed:
			return
		var stage := _resolve_active_stage()
		var sun := _resolve_sun(stage)
		_aerial_sky_color = Color(stage.get("skyColor", WORLD_ATMO_TUNING.fallbackSkyColor))
		_aerial_horizon_color = Color(stage.get("horizonColor", WORLD_ATMO_TUNING.fallbackHorizonColor))
		_aerial_fog_color = Color(stage.get("fogColor", _look.get("fogColor"))).lerp(_aerial_horizon_color, WORLD_ATMO_TUNING.fogHorizonMix)
		_aerial_fog_density = maxf(0, stage.get("fogDensity", _look.get("fogDensity"))) * _active_weather_mult()
		_flora_sun_dir = _aerial_sun_dir
		_has_aerial_params = true
		var fill := _resolve_fill(stage, sun)
		_push_sky_params(fill)
		_bind_lighting(sun, fill)
		_push_aerial_params()
