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
			_detach_camera()
		_world_env = world_env
		_configure_sky(sky_shader)
		_apply_atmosphere_stage()

	func set_quality(quality: String) -> bool:
		if _disposed or not LOOK_QUALITY_TIERS.has(quality):
			return false
		if _tier == LOOK_QUALITY_TIERS[quality]:
			return true
		_detach_ssr()
		_tier = LOOK_QUALITY_TIERS[quality]
		_push_water_param("uWaterCausticOctaves", float(_tier.waterCausticOctaves))
		if _tier.volumetricScale <= 0:
			_detach_volume()
		if _ambience != null:
			_ambience.set_budget(_tier)
		if not _look.is_empty():
			configure_world_atmosphere(_sun_light, _world_env)
		return true

	func quality_budget() -> Dictionary:
		return _tier.duplicate(true)

	# An explicit standalone GLB selection must never change a streamed world's look by accident.
	func apply_glb_look(glb: PackedByteArray) -> bool:
		if _disposed:
			return false
		var parsed := AshfoxWorldBatch._parse_glb_chunks(glb)
		var extras = parsed.get("doc", {}).get("extras")
		if not extras is Dictionary or not extras.get("ashfox") is Dictionary:
			push_error("GLB requires extras.ashfox.look")
			return false
		var value = extras.ashfox.get("look")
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
		_apply_atmosphere_stage()
		return true

	static func _rgb8(rgb: Array) -> Color:
		return Color8(int(rgb[0]), int(rgb[1]), int(rgb[2]))

	static func _linear_rgb(rgb: Array) -> Color:
		return Color(rgb[0], rgb[1], rgb[2])

	# Godot applies this 3D correction after tone mapping. Match worldGradeLut's
	# luminance-normalized linear tints without applying ACES a second time.
	const GRADE_SIZE := 16
	var _grade_cool: Color
	var _grade_warm: Color

	static func _grade_tint(rgb: Array) -> Color:
		var tint := _rgb8(rgb).srgb_to_linear()
		var scale := 0.35 / maxf(tint.get_luminance(), 0.001)
		return Color(0.65 + tint.r * scale, 0.65 + tint.g * scale, 0.65 + tint.b * scale)

	func _grade_slice(blue: int) -> Image:
		var image := Image.create(GRADE_SIZE, GRADE_SIZE, false, Image.FORMAT_RGBAH)
		var step := 1.0 / (GRADE_SIZE - 1)
		for green in range(GRADE_SIZE):
			for red in range(GRADE_SIZE):
				var pixel := Color(red * step, green * step, blue * step)
				image.set_pixel(red, green, pixel * _grade_cool.lerp(_grade_warm, pixel.get_luminance()))
		return image

	var _grade_texture: ImageTexture3D

	func _grade_correction() -> ImageTexture3D:
		var cool := _grade_tint(_look.grade.coolRgb)
		var warm := _grade_tint(_look.grade.warmRgb)
		if _grade_texture != null and cool == _grade_cool and warm == _grade_warm:
			return _grade_texture
		_grade_cool = cool
		_grade_warm = warm
		var slices: Array[Image] = []
		for blue in range(GRADE_SIZE):
			slices.append(_grade_slice(blue))
		_grade_texture = ImageTexture3D.new()
		_grade_texture.create(Image.FORMAT_RGBAH, GRADE_SIZE, GRADE_SIZE, GRADE_SIZE, false, slices)
		return _grade_texture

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
		tint = Color("#9ab0e6").lerp(tint.lerp(Color("#ffba73"), warmth * 0.35), day)
		if 1 - day > t.nightKeyTintThreshold:
			tint = tint.lerp(Color(t.nightSkyFillHex), (1 - day) * t.nightKeyTintMix)
		var twilight := 0.0 if night else 1 - day
		var fill := float(t.nightFillRatio) if night else 1.0
		var energy := (lerpf(maxf(0.32, 0.48 * peak / 1.12), peak * 2.65, day) + float(t.twilightKeyBoost) * twilight) * fill
		_stage_scale = clampf(energy / maxf(peak * 2.65, 0.32), 0, 1)
		_block_gain = float(_look.nightEmissiveGain) * float({"night": 1, "golden_hour": 0.55, "dawn": 0.25}.get(active_time_stage, 0))
		_aerial_sun_dir = _direction(az, elevation)
		_aerial_sun_color = tint * (0.2 + 0.8 * day)
		return {"direction": _direction(az, light_el), "energy": energy, "color": tint, "day": day, "fill": fill, "twilight": twilight}

	func _resolve_fill(stage: Dictionary, sun: Dictionary) -> Dictionary:
		var t := WORLD_ATMO_TUNING
		var day := float(sun.day)
		var ambient := _linear_rgb(stage.get("ambientRgb", t.fallbackAmbientRgb))
		var sky := _linear_rgb(_look.skyBounceRgb).linear_to_srgb()
		sky = _aerial_sky_color.lerp(sky, 0.45).lerp(Color.WHITE, t.hemiSkyMixWhite)
		sky = sky.lerp(ambient.linear_to_srgb(), day * t.hemiDayAmbientMix)
		sky = sky.lerp(Color(t.nightSkyFillHex), (1 - day) * t.nightHemiSkyMix)
		var ground := _rgb8(_look.groundBounceRgb).lerp(_aerial_fog_color, t.hemiGroundFogMix)
		var warm := Color(t.hemiGroundWarmHex).lerp(Color.WHITE, t.hemiGroundWarmWhiteMix)
		ground = ground.lerp(Color(t.hemiGroundCoolHex).lerp(warm, day), day * 0.25)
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
		_aerial_fog_color = Color(stage.get("fogColor", _look.get("fogColor"))).lerp(_aerial_horizon_color, 0.32)
		_aerial_fog_density = maxf(0, stage.get("fogDensity", _look.get("fogDensity"))) * _active_weather_mult()
		_flora_sun_dir = _aerial_sun_dir
		_has_aerial_params = true
		var fill := _resolve_fill(stage, sun)
		_push_sky_params(fill)
		_bind_lighting(sun, fill)
		_push_aerial_params()
