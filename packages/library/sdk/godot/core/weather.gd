	func set_time_stage(stage: String) -> Dictionary:
		for s in manifest.get("worldState", {}).get("timeStages", []):
			if str(s.get("stage", "")) == stage:
				active_time_stage = stage
				_apply_atmosphere_stage()
				return s
		return {}

	var _precip_kind := "none"
	var _drops := 0.0
	var _drops_target := 0.0
	var _impacts := {}
	var _dry_kind := "snow"
	var _snow := 0.0
	var _snow_target := 0.0
	var _wet_ripple_rate := 0.0
	var _wet_has_puddle_target := false
	var _wet_puddle_target := 0.0
	var _wind_speed := 1.0
	var _weather_wind := Vector2(WEATHER_TUNING.calmWindX, WEATHER_TUNING.calmWindZ)

	func set_weather(preset: String) -> Dictionary:
		for w in manifest.get("worldState", {}).get("weatherPresets", []):
			if str(w.get("preset", "")) == preset:
				active_weather = preset
				var precip := clampf(float(w.get("precipIntensity", 1.0)), 0.0, 1.0)
				var kind: String = w.precipKind
				_precip_kind = kind
				var raw_response: Variant = w.get("response")
				var has_inline := raw_response is Dictionary
				var response: Dictionary = raw_response if has_inline else AshfoxWorldWire.WEATHER_DEFAULTS.get(preset, {})
				_wet_target_rain = float(response.get("wetness", 0.0))
				_drops_target = _clamp_unit(response["rain"], 0.0) if response.has("rain") else (precip if kind == "rain" else 0.0)
				_wet_has_puddle_target = false
				if has_inline and raw_response.has("puddleLevel"):
					var raw_p: Variant = raw_response["puddleLevel"]
					if typeof(raw_p) == TYPE_INT or typeof(raw_p) == TYPE_FLOAT:
						var p: float = float(raw_p)
						if not is_nan(p) and not is_inf(p):
							_wet_puddle_target = clampf(p, 0.0, 1.0)
							_wet_has_puddle_target = true
				_wet_ripple_rate = maxf(0.0, float(response["rippleRate"])) if response.has("rippleRate") else (float(AshfoxWorldWire.WEATHER_DEFAULTS.get("rain", {}).get("rippleRate", 0.0)) if _drops_target > 0.0 else 0.0)
				if kind != "none":
					_weather_effects.erase(kind)
					_impacts.erase(kind)
					var effect = w.get("precipPreset")
					var impact = response.get("impact")
					if effect != null and _vfx_presets.has(effect):
						_weather_effects[kind] = _vfx_presets[effect]
						if impact != null and _vfx_presets.has(impact):
							_impacts[kind] = _vfx_presets[impact]
				if kind in ["snow", "ash"]:
					_dry_kind = kind
				_snow_target = precip if kind == _dry_kind else 0.0
				_wind_speed = float(w.get("windSpeed", 1.0))
				_weather_wind = Vector2(WEATHER_TUNING.calmWindX, WEATHER_TUNING.calmWindZ) * _wind_speed
				_apply_atmosphere_stage()
				return w
		return {}

	static func _clamp_unit(value: Variant, fallback: float) -> float:
		var n: float = float(value)
		return fallback if is_nan(n) or is_inf(n) else clampf(n, 0.0, 1.0)

	static func _wet_approach_asym(y0: float, g0: float, g1: float, dt: float, rise_sec: float, fall_sec: float) -> float:
		var time_sec: float = rise_sec if (g0 + g1) * 0.5 > y0 else fall_sec
		var decay: float = exp(-dt / time_sec)
		return g1 + (y0 - g0) * decay - ((g1 - g0) * time_sec * (1.0 - decay)) / dt

	static func _wet_puddle_step(p0: float, wa: float, wb: float, dt: float) -> float:
		if dt <= 0.0: return p0
		var inv_span := ASHFOX_WET_PUDDLE_MAX_COVERAGE / (1.0 - ASHFOX_WET_PUDDLE_THRESHOLD)
		return _wet_approach_asym(p0, maxf(0.0, wa - ASHFOX_WET_PUDDLE_THRESHOLD) * inv_span, maxf(0.0, wb - ASHFOX_WET_PUDDLE_THRESHOLD) * inv_span, dt, ASHFOX_WET_PUDDLE_FILL_SEC, ASHFOX_WET_PUDDLE_DRAIN_SEC)

	func set_wetness(state: Dictionary) -> Dictionary:
		if state.has("rainIntensity"):
			var r: float = float(state["rainIntensity"])
			if not is_nan(r) and not is_inf(r):
				_wet_rain_intensity = clampf(r, 0.0, 1.0)
				_wet_target_rain = _wet_rain_intensity
				_drops = _wet_rain_intensity
				_drops_target = _wet_rain_intensity
		if state.has("surfaceWetness"): _wet_surface = _clamp_unit(state["surfaceWetness"], _wet_surface)
		if state.has("puddleCoverage"): _wet_puddle = _clamp_unit(state["puddleCoverage"], _wet_puddle)
		if state.has("rippleRate"):
			var hz: float = float(state["rippleRate"])
			if not is_nan(hz) and not is_inf(hz):
				_wet_ripple_rate = maxf(0.0, hz)
		elif state.has("rainIntensity"):
			_wet_ripple_rate = float(AshfoxWorldWire.WEATHER_DEFAULTS.get("rain", {}).get("rippleRate", 0.0)) if _wet_rain_intensity > 0.0 else 0.0
		_push_wetness_params()
		return get_wetness()

	func get_wetness() -> Dictionary:
		return {"rainIntensity": _wet_rain_intensity, "surfaceWetness": _wet_surface, "puddleCoverage": _wet_puddle}

	func update_wetness(dt: float) -> Dictionary:
		if _disposed or dt <= 0.0 or is_nan(dt) or is_inf(dt): return get_wetness()
		var decay: float = exp(-dt / ASHFOX_WET_RAIN_RAMP_SEC)
		_drops = _drops_target + (_drops - _drops_target) * decay
		_snow = _snow_target + (_snow - _snow_target) * decay
		var prev_r := _wet_rain_intensity
		var prev_w := _wet_surface
		var prev_p := _wet_puddle
		var prev_t := _wet_ripple_time
		var steps: int = mini(2048, maxi(1, int(ceil(dt / 0.25))))
		var h: float = dt / float(steps)
		var wetness: float = prev_w
		var puddles: float = _wet_approach_asym(prev_p, _wet_puddle_target, _wet_puddle_target, dt, ASHFOX_WET_PUDDLE_FILL_SEC, ASHFOX_WET_PUDDLE_DRAIN_SEC) if _wet_has_puddle_target else prev_p
		for i in range(steps):
			var w0: float = wetness
			var ra: float = _wet_target_rain + (prev_r - _wet_target_rain) * exp(-(float(i) * h) / ASHFOX_WET_RAIN_RAMP_SEC)
			var rb: float = _wet_target_rain + (prev_r - _wet_target_rain) * exp(-(float(i + 1) * h) / ASHFOX_WET_RAIN_RAMP_SEC)
			wetness = _wet_approach_asym(w0, minf(1.0, ra / ASHFOX_WET_SATURATION_RAIN), minf(1.0, rb / ASHFOX_WET_SATURATION_RAIN), h, ASHFOX_WET_WETTING_SEC, ASHFOX_WET_DRYING_SEC)
			if not _wet_has_puddle_target:
				if (w0 - ASHFOX_WET_PUDDLE_THRESHOLD) * (wetness - ASHFOX_WET_PUDDLE_THRESHOLD) >= 0.0:
					puddles = _wet_puddle_step(puddles, w0, wetness, h)
				else:
					var split: float = (h * (ASHFOX_WET_PUDDLE_THRESHOLD - w0)) / (wetness - w0)
					puddles = _wet_puddle_step(_wet_puddle_step(puddles, w0, ASHFOX_WET_PUDDLE_THRESHOLD, split), ASHFOX_WET_PUDDLE_THRESHOLD, wetness, h - split)
		_wet_rain_intensity = clampf(_wet_target_rain + (prev_r - _wet_target_rain) * decay, 0.0, 1.0)
		_wet_surface = clampf(wetness, 0.0, 1.0)
		_wet_puddle = clampf(puddles, 0.0, 1.0)
		if _wet_ripple_rate > 0.0 and (_wet_rain_intensity > 0.0 or _wet_surface > 0.0): _wet_ripple_time = fmod(_wet_ripple_time + dt, 3600.0)
		if _wet_rain_intensity != prev_r or _wet_surface != prev_w or _wet_puddle != prev_p or _wet_ripple_time != prev_t:
			_push_wetness_params()
		return get_wetness()
