	var _tier: Dictionary
	var _look: Dictionary
	var _anchor: Dictionary
	var _stage_scale: float
	var _block_gain: float
	var _cloud_density: float = 1.0
	var _cloud_contrast: float = 1.0

	func _initialize_look(quality: String) -> void:
		_tier = LOOK_QUALITY_TIERS[quality]
		_look = manifest.get("atmosphere", {})
		_sync_voxel_gi_for_tier(quality)
		_apply_look_weather()
		_apply_atmosphere_stage()

	func _apply_look_weather() -> void:
		if not _look.has("weather"):
			return
		var w: Dictionary = _look.weather
		_wet_rain_intensity = _clamp_unit(w.rain, 0.0)
		_wet_target_rain = _wet_rain_intensity
		_drops = _wet_rain_intensity
		_drops_target = _wet_rain_intensity
		_wet_surface = _clamp_unit(w.wetness, 0.0)
		_wet_puddle = _clamp_unit(w.puddleLevel, 0.0)
		_wet_ripple_rate = maxf(0.0, float(w.rippleRate))
		_push_wetness_params()

	func configure_world_atmosphere(sun_light: DirectionalLight3D = null) -> void:
		if _look.is_empty():
			push_error("Supply a world atmosphere or apply_glb_look first")
			return
		_sun_light = sun_light
		_apply_atmosphere_stage()

	func set_quality(quality: String) -> bool:
		if _disposed or not LOOK_QUALITY_TIERS.has(quality):
			return false
		if _tier == LOOK_QUALITY_TIERS[quality] and _gi_tier_name == quality:
			return true
		_tier = LOOK_QUALITY_TIERS[quality]
		_sync_voxel_gi_for_tier(quality)
		_push_water_param("uWaterCausticOctaves", float(_tier.waterCausticOctaves))
		for sm in _terrain_arr_mats:
			if is_instance_valid(sm):
				_surface_quality(sm)
		for sm in _baked_materials.values():
			_surface_quality(sm)
		if _ambience != null:
			_ambience.set_budget(_tier)
		if not _look.is_empty():
			_apply_atmosphere_stage()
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
			"clouds": value.clouds, "grade": value.grade,
			"blockLightRgb": value.blockLightRgb, "nightEmissiveGain": value.nightEmissiveGain,
			"exposureEv": value.exposureEv
		}
		if value.has("valleyMist"):
			_look.valleyMist = value.valleyMist
		if value.has("weather"):
			_look.weather = value.weather
		active_time_stage = value.anchorStage
		_anchor = {
			"stage": active_time_stage, "ambientRgb": value.bounce.ambientRgb,
			"sunElevationDeg": value.sun.elevationDeg, "sunAzimuthDeg": value.sun.azimuthDeg,
			"skyColor": _rgb8(value.sky.zenithRgb), "horizonColor": _rgb8(value.sky.horizonRgb),
			"fogColor": value.fog.color, "fogDensity": value.fog.density
		}
		_apply_look_weather()
		_apply_atmosphere_stage()
		return true

	static func _rgb8(rgb: Array) -> Color:
		return Color8(int(rgb[0]), int(rgb[1]), int(rgb[2]))

	static func _linear_rgb(rgb: Array) -> Color:
		return Color(rgb[0], rgb[1], rgb[2])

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

	static func _ray_dist(r: float, mu: float) -> float:
		return maxf(-r * mu + sqrt(maxf(r * r * (mu * mu - 1.0) + 41216400.0, 0.0)), 0.0)

	static func _eval_sky_slice(mu: float, sun_y: float, s: Color, mie: float, lift: float) -> Array:
		var t_max := _ray_dist(6360.2, mu)
		var m_sc := 0.65 + clampf(mie, 0.0, 2.0) * 1.45
		var b_r := Vector3(0.005802, 0.013558, 0.0331)
		var b_o := Vector3(0.00065, 0.001881, 0.000085)
		var sum_r := Vector3.ZERO
		var sum_m := Vector3.ZERO
		var od_v := Vector3.ZERO
		var mu_s := clampf(sun_y, -1.0, 1.0)
		var mu_sc := maxf(mu_s, -0.25)
		for i in range(8):
			var t0 := t_max * pow(float(i) / 8.0, 2.0)
			var t1 := t_max * pow(float(i + 1) / 8.0, 2.0)
			var tm := 0.5 * (t0 + t1)
			var ds := t1 - t0
			var r := sqrt(maxf(40452144.04 + 12720.4 * tm * mu + tm * tm, 40449600.0))
			var alt := maxf(r - 6360.0, 0.0)
			var d_r := exp(-alt / 8.0) * ds
			var d_m := exp(-alt / 1.2) * ds
			od_v += Vector3(d_r, d_m, maxf(0.0, 1.0 - absf(alt - 25.0) / 15.0) * ds)
			var mu_h := -sqrt(maxf(1.0 - pow(6360.0 / r, 2.0), 0.0))
			var vis := smoothstep(mu_h - 0.06, mu_h + 0.03, mu_s)
			var ts := _ray_dist(r, mu_sc)
			var od := od_v
			for j in range(3):
				var u := (float(j) + 0.5) / 3.0
				var t := ts * u * u
				var a := maxf(sqrt(maxf(r * r + 2.0 * r * t * mu_sc + t * t, 40449600.0)) - 6360.0, 0.0)
				od += Vector3(exp(-a / 8.0), exp(-a / 1.2), maxf(0.0, 1.0 - absf(a - 25.0) / 15.0)) * (ts * 2.0 * u / 3.0)
			var tau := b_r * od.x + Vector3.ONE * (0.0044 * m_sc * od.y) + b_o * od.z
			var tr := Vector3(exp(-minf(tau.x, 40.0)), exp(-minf(tau.y, 40.0)), exp(-minf(tau.z, 40.0))) * vis
			sum_r += tr * d_r
			sum_m += tr * d_m
		var sv := Vector3(s.r, s.g, s.b) * (18.0 * lift)
		return [sum_r * b_r * sv, sum_m * (0.003996 * m_sc) * sv]

	func _update_physical_horizon_basis() -> void:
		var s := _aerial_sun_color.srgb_to_linear()
		var z := _aerial_sky_color.srgb_to_linear()
		var h := _aerial_horizon_color.srgb_to_linear()
		var lift := smoothstep(-0.18, 0.06, _aerial_sun_dir.y)
		var low_h := exp(-0.0055) * smoothstep(-0.08, 0.04, _aerial_sun_dir.y) * clampf(float(_look.alpenglow), 0.0, 1.5) * 0.7 if lift > 0.0 else 0.0
		_aerial_horizon_base = Vector3(0.052, 0.068, 0.11).lerp(Vector3(0.024, 0.036, 0.068), 1.0 - exp(-0.0035)) + Vector3(h.r, h.g, h.b).lerp(Vector3(z.r, z.g, z.b), 1.0 - exp(-0.004)) * 0.18 + Vector3(s.r * 0.24, s.g * 0.11, s.b * 0.03) * low_h
		if lift <= 0.0:
			_aerial_horizon_rayleigh = Vector3.ZERO; _aerial_horizon_mie = Vector3.ZERO; _aerial_upper_rayleigh = Vector3.ZERO
			return
		var h0 := _eval_sky_slice(0.001, _aerial_sun_dir.y, s, float(_look.mieHalo), lift)
		_aerial_horizon_rayleigh = h0[0]; _aerial_horizon_mie = h0[1]
		_aerial_upper_rayleigh = _eval_sky_slice(0.14, _aerial_sun_dir.y, s, float(_look.mieHalo), lift)[0]

	func _apply_atmosphere_stage() -> void:
		if _look.is_empty() or _disposed:
			return
		var stage := _resolve_active_stage()
		var sun := _resolve_sun(stage)
		_aerial_sky_color = Color(stage.get("skyColor", WORLD_ATMO_TUNING.fallbackSkyColor))
		_aerial_horizon_color = Color(stage.get("horizonColor", WORLD_ATMO_TUNING.fallbackHorizonColor))
		_aerial_fog_color = Color(stage.get("fogColor", _look.get("fogColor"))).lerp(_aerial_horizon_color, WORLD_ATMO_TUNING.fogHorizonMix)
		_aerial_fog_density = maxf(0, stage.get("fogDensity", _look.get("fogDensity"))) * _active_weather_mult()
		var clouds: Dictionary = _look.get("clouds", {})
		_cloud_density = maxf(0.0, float(clouds.get("density", WORLD_ATMO_TUNING.defaultCloudDensity)))
		_cloud_contrast = maxf(0.0, float(clouds.get("contrast", WORLD_ATMO_TUNING.defaultCloudContrast)))
		_update_physical_horizon_basis()
		_flora_sun_dir = _aerial_sun_dir
		_has_aerial_params = true
		_bind_lighting(sun)
		_push_aerial_params()
