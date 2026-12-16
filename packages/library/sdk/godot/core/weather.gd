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
	var _wind_speed := 1.0
	var _weather_wind := Vector2(WEATHER_TUNING.calmWindX, WEATHER_TUNING.calmWindZ)

	func set_weather(preset: String) -> Dictionary:
		for w in manifest.get("worldState", {}).get("weatherPresets", []):
			if str(w.get("preset", "")) == preset:
				active_weather = preset
				var precip := clampf(float(w.get("precipIntensity", 1.0)), 0.0, 1.0)
				var kind: String = w.precipKind
				_precip_kind = kind
				var response: Dictionary = w.get("response", AshfoxWorldWire.WEATHER_DEFAULTS.get(preset, {}))
				_wet_target_rain = float(response.get("wetness", 0.0))
				_drops_target = precip if kind == "rain" else 0.0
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
				_push_wetness_params()
				return w
		return {}

	static func _wet_approach_moving(y0: float, g0: float, g1: float, dt: float, time_sec: float) -> float:
		var decay: float = exp(-dt / time_sec)
		var lag: float = ((g1 - g0) * time_sec * (1.0 - decay)) / dt
		return g1 + (y0 - g0) * decay - lag

	static func _wet_approach_asym(y0: float, g0: float, g1: float, dt: float, rise_sec: float, fall_sec: float) -> float:
		return _wet_approach_moving(y0, g0, g1, dt, rise_sec if (g0 + g1) * 0.5 > y0 else fall_sec)

	static func _wet_puddle_target(wetness: float) -> float:
		return (maxf(0.0, wetness - ASHFOX_WET_PUDDLE_THRESHOLD) / (1.0 - ASHFOX_WET_PUDDLE_THRESHOLD)) * ASHFOX_WET_PUDDLE_MAX_COVERAGE

	static func _wet_advance_puddles(p0: float, w0: float, w1: float, dt: float) -> float:
		var crosses: bool = (w0 - ASHFOX_WET_PUDDLE_THRESHOLD) * (w1 - ASHFOX_WET_PUDDLE_THRESHOLD) < 0.0
		if not crosses:
			return _wet_approach_asym(p0, _wet_puddle_target(w0), _wet_puddle_target(w1), dt, ASHFOX_WET_PUDDLE_FILL_SEC, ASHFOX_WET_PUDDLE_DRAIN_SEC)
		var split: float = (dt * (ASHFOX_WET_PUDDLE_THRESHOLD - w0)) / (w1 - w0)
		var mid: float = _wet_approach_asym(p0, _wet_puddle_target(w0), _wet_puddle_target(ASHFOX_WET_PUDDLE_THRESHOLD), split, ASHFOX_WET_PUDDLE_FILL_SEC, ASHFOX_WET_PUDDLE_DRAIN_SEC) if split > 0.0 else p0
		return _wet_approach_asym(mid, _wet_puddle_target(ASHFOX_WET_PUDDLE_THRESHOLD), _wet_puddle_target(w1), dt - split, ASHFOX_WET_PUDDLE_FILL_SEC, ASHFOX_WET_PUDDLE_DRAIN_SEC) if dt - split > 0.0 else mid

	func set_wetness(state: Dictionary) -> Dictionary:
		if state.has("rainIntensity"):
			var r: float = float(state["rainIntensity"])
			if not is_nan(r) and not is_inf(r):
				_wet_rain_intensity = clampf(r, 0.0, 1.0)
				_wet_target_rain = _wet_rain_intensity
				_drops = _wet_rain_intensity
				_drops_target = _drops
		if state.has("surfaceWetness"):
			var w: float = float(state["surfaceWetness"])
			if not is_nan(w) and not is_inf(w):
				_wet_surface = clampf(w, 0.0, 1.0)
		if state.has("puddleCoverage"):
			var p: float = float(state["puddleCoverage"])
			if not is_nan(p) and not is_inf(p):
				_wet_puddle = clampf(p, 0.0, 1.0)
		_push_wetness_params()
		return get_wetness()

	func get_wetness() -> Dictionary:
		return {
			"rainIntensity": _wet_rain_intensity,
			"surfaceWetness": _wet_surface,
			"puddleCoverage": _wet_puddle,
		}

	func update_wetness(dt: float) -> Dictionary:
		if _disposed or dt <= 0.0 or is_nan(dt) or is_inf(dt):
			return get_wetness()
		_drops = _drops_target + (_drops - _drops_target) * exp(-dt / ASHFOX_WET_RAIN_RAMP_SEC)
		_snow = _snow_target + (_snow - _snow_target) * exp(-dt / ASHFOX_WET_RAIN_RAMP_SEC)
		var steps: int = mini(2048, maxi(1, int(ceil(dt / 0.25))))
		var h: float = dt / float(steps)
		var r0: float = _wet_rain_intensity
		var wetness: float = _wet_surface
		var puddles: float = _wet_puddle
		for i in range(steps):
			var w0: float = wetness
			var ra: float = _wet_target_rain + (r0 - _wet_target_rain) * exp(-(float(i) * h) / ASHFOX_WET_RAIN_RAMP_SEC)
			var rb: float = _wet_target_rain + (r0 - _wet_target_rain) * exp(-(float(i + 1) * h) / ASHFOX_WET_RAIN_RAMP_SEC)
			wetness = _wet_approach_asym(w0, minf(1.0, ra / ASHFOX_WET_SATURATION_RAIN), minf(1.0, rb / ASHFOX_WET_SATURATION_RAIN), h, ASHFOX_WET_WETTING_SEC, ASHFOX_WET_DRYING_SEC)
			puddles = _wet_advance_puddles(puddles, w0, wetness, h)
		_wet_rain_intensity = clampf(_wet_target_rain + (r0 - _wet_target_rain) * exp(-dt / ASHFOX_WET_RAIN_RAMP_SEC), 0.0, 1.0)
		_wet_surface = clampf(wetness, 0.0, 1.0)
		_wet_puddle = clampf(puddles, 0.0, 1.0)
		if _wet_rain_intensity > 0.0 or _wet_surface > 0.0:
			_wet_ripple_time = fmod(_wet_ripple_time + dt, 3600.0)
		_push_wetness_params()
		return get_wetness()
