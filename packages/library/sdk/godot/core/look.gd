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

	const _LOOK_OWNER_ENV := "_ashfox_env_owners"
	const _LOOK_OWNER_SUN := "_ashfox_sun_owners"
	const _LOOK_OWNER_ROUGH := "_ashfox_rough_owners"
	const _LOOK_UNSUPPORTED := ["clouds.volumetricShape", "clouds.altitude", "clouds.contrast", "grade.colorLut"]
	const _LOOK_APPROXIMATIONS := ["clouds.coverage/density mapped to PhysicalSkyMaterial turbidity/mie haze without attenuating resolved lighting", "alpenglow folded into horizon turbidity", "StandardMaterial3D wetness maps only roughness with grade.wetRoughnessFloor; rain/puddleLevel/rippleRate unsupported"]

	static func _is_finite_num(v: Variant) -> bool:
		return (typeof(v) == TYPE_INT or typeof(v) == TYPE_FLOAT) and is_finite(float(v))

	static func _is_nonneg_vec3(v: Variant) -> bool:
		return v is Array and v.size() == 3 and _is_finite_num(v[0]) and _is_finite_num(v[1]) and _is_finite_num(v[2]) and float(v[0]) >= 0.0 and float(v[1]) >= 0.0 and float(v[2]) >= 0.0

	static func _is_srgb8_vec3(v: Variant) -> bool:
		if not (v is Array and v.size() == 3):
			return false
		for c in v:
			if not _is_finite_num(c) or float(c) < 0.0 or float(c) > 255.0:
				return false
		return true

	static func _luma_709(c: Color) -> float:
		return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b

	static func _range_err(doc: Dictionary, key: String, lo: float, hi: float, label: String, required: bool = false) -> String:
		if not doc.has(key):
			return "%s.%s is required" % [label, key] if required else ""
		var v: Variant = doc[key]
		if not _is_finite_num(v) or float(v) < lo or float(v) > hi:
			return "%s.%s must be finite in [%s, %s]" % [label, key, lo, hi]
		return ""

	static func _look_data_error(look: Dictionary, stage: Dictionary) -> String:
		if not _is_nonneg_vec3(look.get("sunKeyRgb")): return "atmosphere.sunKeyRgb must be 3 finite non-negative numbers"
		if not _is_nonneg_vec3(look.get("skyBounceRgb")): return "atmosphere.skyBounceRgb must be 3 finite non-negative numbers"
		if not _is_srgb8_vec3(look.get("groundBounceRgb")): return "atmosphere.groundBounceRgb must be 3 sRGB bytes in [0, 255]"
		if not _is_finite_num(look.get("exposureEv")): return "atmosphere.exposureEv must be finite"
		if look.has("fogDensity") and (not _is_finite_num(look["fogDensity"]) or float(look["fogDensity"]) < 0.0): return "atmosphere.fogDensity must be finite and >= 0"
		if look.has("fogHeightFalloff") and (not _is_finite_num(look["fogHeightFalloff"]) or float(look["fogHeightFalloff"]) < 0.0): return "atmosphere.fogHeightFalloff must be finite and >= 0"
		if look.has("clouds"):
			if not (look["clouds"] is Dictionary): return "atmosphere.clouds must be a Dictionary"
			var ce := _range_err(look["clouds"], "coverage", 0.0, 1.0, "clouds", true)
			if ce != "": return ce
			for k in ["density", "contrast"]:
				if look["clouds"].has(k) and (not _is_finite_num(look["clouds"][k]) or float(look["clouds"][k]) < 0.0): return "clouds.%s must be finite and >= 0" % k
		if look.has("valleyMist"):
			if not (look["valleyMist"] is Dictionary): return "atmosphere.valleyMist must be a Dictionary"
			if not _is_finite_num(look["valleyMist"].get("altitude")): return "valleyMist.altitude must be finite"
			var me := _range_err(look["valleyMist"], "density", 0.0, 1.0, "valleyMist", true)
			if me != "": return me
		if look.has("weather"):
			if not (look["weather"] is Dictionary): return "atmosphere.weather must be a Dictionary"
			for k in ["rain", "wetness", "puddleLevel"]:
				var we := _range_err(look["weather"], k, 0.0, 1.0, "weather", true)
				if we != "": return we
			if not _is_finite_num(look["weather"].get("rippleRate")) or float(look["weather"]["rippleRate"]) < 0.0: return "weather.rippleRate must be finite and >= 0"
		if look.has("grade"):
			if not (look["grade"] is Dictionary): return "atmosphere.grade must be a Dictionary"
			var ge := _range_err(look["grade"], "wetRoughnessFloor", 0.0, 1.0, "grade")
			if ge != "": return ge
		if not stage.has("sunElevationDeg") and not look.has("sunElevationDeg"): return "Missing sunElevationDeg"
		if not stage.has("sunAzimuthDeg") and not look.has("sunAzimuthDeg"): return "Missing sunAzimuthDeg"
		for k in ["sunElevationDeg", "sunAzimuthDeg"]:
			if stage.has(k) and not _is_finite_num(stage[k]): return "stage.%s must be finite" % k
		if stage.has("fogDensity") and (not _is_finite_num(stage["fogDensity"]) or float(stage["fogDensity"]) < 0.0): return "stage.fogDensity must be finite and >= 0"
		for k in ["skyColor", "horizonColor", "fogColor"]:
			if stage.has(k) and not (stage[k] is Color) and not AshfoxWorldWire._is_hex_color(stage[k]): return "Invalid stage.%s color" % k
		return ""

	static func _push_owner(target: Object, meta_key: String, owner_id: int, original: Variant, value: Variant) -> void:
		var state: Dictionary = target.get_meta(meta_key) if target.has_meta(meta_key) else {"original": original, "stack": []}
		if not target.has_meta(meta_key):
			target.set_meta(meta_key, state)
		var stack: Array = state["stack"]
		for entry in stack:
			if int(entry["owner"]) == owner_id:
				entry["value"] = value
				return
		stack.append({"owner": owner_id, "value": value})

	static func _pop_owner(target: Object, meta_key: String, owner_id: int) -> Dictionary:
		if not target.has_meta(meta_key):
			return {"apply": false}
		var state: Dictionary = target.get_meta(meta_key)
		var stack: Array = state["stack"]
		var was_top := not stack.is_empty() and int(stack[stack.size() - 1]["owner"]) == owner_id
		for i in range(stack.size() - 1, -1, -1):
			if int(stack[i]["owner"]) == owner_id:
				stack.remove_at(i)
		if stack.is_empty():
			target.remove_meta(meta_key)
			return {"apply": true, "value": state["original"]}
		if was_top:
			return {"apply": true, "value": stack[stack.size() - 1]["value"]}
		return {"apply": false}

	static func _is_top_owner(target: Object, meta_key: String, owner_id: int) -> bool:
		if not target.has_meta(meta_key):
			return false
		var stack: Array = target.get_meta(meta_key)["stack"]
		return not stack.is_empty() and int(stack[stack.size() - 1]["owner"]) == owner_id

	func _parse_material_targets(targets: Variant) -> Dictionary:
		var eligible: Array[StandardMaterial3D] = []
		var unsupported: Array[String] = []
		if targets == null:
			return {"ok": true, "error": "", "eligible": eligible, "unsupported": unsupported}
		var list: Array
		if targets is Array:
			list = targets
		elif targets is Material:
			list = [targets]
		else:
			return {"ok": false, "error": "Unsupported material target; expected StandardMaterial3D or Array", "eligible": eligible, "unsupported": ["material_targets"]}
		for i in range(list.size()):
			var item: Variant = list[i]
			if not (item is Material):
				return {"ok": false, "error": "material_targets[%d] must be a Material" % i, "eligible": eligible, "unsupported": ["material_targets[%d]" % i]}
			if item is StandardMaterial3D:
				if (item as StandardMaterial3D).shading_mode == BaseMaterial3D.SHADING_MODE_UNSHADED:
					unsupported.append("material_targets[%d]:unshaded" % i)
				else:
					eligible.append(item as StandardMaterial3D)
			else:
				unsupported.append("material_targets[%d]:%s" % [i, item.get_class()])
		return {"ok": true, "error": "", "eligible": eligible, "unsupported": unsupported}

	func _release_world_env() -> void:
		if _world_env != null and is_instance_valid(_world_env):
			var res := _pop_owner(_world_env, _LOOK_OWNER_ENV, get_instance_id())
			if bool(res["apply"]):
				_world_env.environment = res["value"]
		_world_env = null
		_owned_env = null
		_owned_sky = null
		_owned_sky_mat = null

	func _acquire_world_env(target: WorldEnvironment) -> void:
		if _world_env == target and _owned_env != null:
			return
		_release_world_env()
		_world_env = target
		var owner_id := get_instance_id()
		var base_env: Environment = target.get_meta(_LOOK_OWNER_ENV)["original"] if target.has_meta(_LOOK_OWNER_ENV) else target.environment
		_owned_env = base_env.duplicate(false) as Environment if base_env != null else Environment.new()
		_owned_sky = Sky.new()
		_owned_sky_mat = PhysicalSkyMaterial.new()
		_owned_sky.sky_material = _owned_sky_mat
		_owned_env.sky = _owned_sky
		_owned_env.background_mode = Environment.BG_SKY
		_push_owner(target, _LOOK_OWNER_ENV, owner_id, target.environment, _owned_env)
		target.environment = _owned_env

	func _release_sun_light() -> void:
		if _sun_light != null and is_instance_valid(_sun_light):
			var res := _pop_owner(_sun_light, _LOOK_OWNER_SUN, get_instance_id())
			if bool(res["apply"]):
				var st: Dictionary = res["value"]
				_sun_light.light_color = st["color"]
				_sun_light.light_energy = st["energy"]
				if st.has("direction"):
					var dir: Vector3 = st["direction"]
					var up := Vector3.FORWARD if absf(dir.y) > 0.999 else Vector3.UP
					_sun_light.look_at_from_position(dir * WORLD_ATMO_TUNING.skyRadius, Vector3.ZERO, up)
				elif st.has("transform"):
					_sun_light.transform = st["transform"]
		_sun_light = null

	func _release_material_targets() -> void:
		var owner_id := get_instance_id()
		for mat in _mat_snapshots:
			if is_instance_valid(mat):
				var res := _pop_owner(mat, _LOOK_OWNER_ROUGH, owner_id)
				if bool(res["apply"]):
					mat.roughness = float(res["value"])
		_mat_snapshots.clear()

	func _acquire_material_targets(eligible: Array[StandardMaterial3D]) -> void:
		var same := eligible.size() == _mat_snapshots.size()
		if same:
			for i in range(eligible.size()):
				if _mat_snapshots[i] != eligible[i]:
					same = false
					break
		if same:
			return
		_release_material_targets()
		var owner_id := get_instance_id()
		for mat in eligible:
			_push_owner(mat, _LOOK_OWNER_ROUGH, owner_id, mat.roughness, mat.roughness)
			_mat_snapshots.append(mat)

	func _apply_wetness_to_material_targets() -> void:
		if _mat_snapshots.is_empty():
			return
		var owner_id := get_instance_id()
		var floor_r: float = clampf(float(_look.get("grade", {}).get("wetRoughnessFloor", 0.12)), 0.0, 1.0)
		var wet := clampf(_wet_surface, 0.0, 1.0)
		for mat in _mat_snapshots:
			if not is_instance_valid(mat) or not mat.has_meta(_LOOK_OWNER_ROUGH):
				continue
			var orig_r := float(mat.get_meta(_LOOK_OWNER_ROUGH)["original"])
			var eff_floor := minf(orig_r, floor_r)
			var target_r := orig_r if wet <= 0.0 else maxf(eff_floor, orig_r * (1.0 - 0.65 * wet))
			_push_owner(mat, _LOOK_OWNER_ROUGH, owner_id, orig_r, target_r)
			if _is_top_owner(mat, _LOOK_OWNER_ROUGH, owner_id):
				mat.roughness = target_r

	func get_look_report() -> Dictionary:
		return _look_report.duplicate(true)

	func unbind_world_atmosphere() -> void:
		_release_material_targets()
		_release_world_env()
		_release_sun_light()

	func _apply_look_weather() -> void:
		if not _look.has("weather") or not (_look["weather"] is Dictionary):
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

	func configure_world_atmosphere(sun_light: DirectionalLight3D = null, world_env: Variant = null, material_targets: Variant = null) -> Dictionary:
		if _disposed:
			return {"ok": false, "error": "World handle is disposed", "unsupported": []}
		if _look.is_empty():
			return {"ok": false, "error": "Supply a world atmosphere or apply_glb_look first", "unsupported": []}
		if world_env != null and not (world_env is WorldEnvironment):
			return {"ok": false, "error": "Unsupported world environment target; expected WorldEnvironment", "unsupported": ["world_env"]}
		var mat_res := _parse_material_targets(material_targets)
		if not bool(mat_res["ok"]):
			return {"ok": false, "error": mat_res["error"], "unsupported": mat_res["unsupported"]}
		var err := _look_data_error(_look, _resolve_active_stage())
		if err != "":
			return {"ok": false, "error": err, "unsupported": []}
		if _sun_light != sun_light:
			_release_sun_light()
			_sun_light = sun_light
			if _sun_light != null:
				_push_owner(_sun_light, _LOOK_OWNER_SUN, get_instance_id(), {"color": _sun_light.light_color, "energy": _sun_light.light_energy, "transform": _sun_light.transform}, {})
		if world_env != null:
			_acquire_world_env(world_env as WorldEnvironment)
		else:
			_release_world_env()
		_acquire_material_targets(mat_res["eligible"])
		_apply_atmosphere_stage()
		var unsupported: Array = _LOOK_UNSUPPORTED.duplicate()
		unsupported.append_array(mat_res["unsupported"])
		_look_report["ok"] = true
		_look_report["error"] = ""
		_look_report["unsupported"] = unsupported
		_look_report["approximations"] = _LOOK_APPROXIMATIONS.duplicate()
		_look_report["weatherPresent"] = _look.has("weather")
		return get_look_report()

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
		var elevation := float(stage.get("sunElevationDeg", _look.get("sunElevationDeg", t.fallbackSunElevationDeg)))
		var az := deg_to_rad(float(stage.get("sunAzimuthDeg", _look.get("sunAzimuthDeg", t.fallbackSunAzimuthDeg))))
		var light_el := elevation if elevation >= 0 else maxf(18, 10 - elevation)
		var day := clampf((elevation + 6) / 24, 0, 1)
		var night := active_time_stage == "night"
		var key := _linear_rgb(_look.sunKeyRgb)
		var sky_lin := _linear_rgb(_look.skyBounceRgb)
		var raw_peak := maxf(key.r, maxf(key.g, key.b))
		var twilight := 0.0 if night else 1 - day
		var fill := float(t.nightFillRatio) if night else 1.0
		var energy := 0.0
		var tint := Color.BLACK
		if raw_peak > 0.0:
			tint = Color(key.r / raw_peak, key.g / raw_peak, key.b / raw_peak).linear_to_srgb()
			var warmth := 1.0 - clampf((light_el - 12) / 42, 0, 1)
			tint = Color(t.sunNightHex).lerp(tint.lerp(Color(t.sunWarmHex), warmth * t.sunWarmMix), day)
			if 1 - day > t.nightKeyTintThreshold:
				tint = tint.lerp(Color(t.nightSkyFillHex), (1 - day) * t.nightKeyTintMix)
			energy = (lerpf(maxf(t.sunNightMin, t.sunNightBase * raw_peak / t.refSunKeyMax), raw_peak * t.sunKeyScale, day) + float(t.twilightKeyBoost) * twilight) * fill
			_stage_scale = clampf(energy / maxf(raw_peak * t.sunKeyScale, t.sunNightMin), 0, 1)
		else:
			_stage_scale = 0.0
		var stage_gain := 1.0 if night else (float(t.emissiveGoldenHourGain) if active_time_stage == "golden_hour" else (float(t.emissiveDawnGain) if active_time_stage == "dawn" else 0.0))
		_block_gain = float(_look.nightEmissiveGain) * stage_gain
		_aerial_sun_dir = _direction(az, elevation)
		_aerial_sun_color = tint * (t.skyNightSunScale + (1.0 - t.skyNightSunScale) * day)
		# Horizontal Rec.709 luminance applies solar incidence exactly once; report terms separately when sky is zero.
		var direct_lum := _luma_709(key) * maxf(0.0, sin(deg_to_rad(elevation)))
		var sky_lum := _luma_709(sky_lin)
		var ratio: Variant = (direct_lum / sky_lum) if sky_lum > 0.0 else null
		_look_report["directLuminance"] = direct_lum
		_look_report["skyLuminance"] = sky_lum
		_look_report["directToSkyRatio"] = ratio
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
		_aerial_fog_color = Color(stage.get("fogColor", _look.get("fogColor", WORLD_ATMO_TUNING.fallbackFogColor))).lerp(_aerial_horizon_color, WORLD_ATMO_TUNING.fogHorizonMix)
		_aerial_fog_density = maxf(0.0, float(stage.get("fogDensity", _look.get("fogDensity", 0.0)))) * _active_weather_mult()
		var clouds: Dictionary = _look.get("clouds", {})
		_cloud_density = maxf(0.0, float(clouds.get("density", WORLD_ATMO_TUNING.defaultCloudDensity)))
		_cloud_contrast = maxf(0.0, float(clouds.get("contrast", WORLD_ATMO_TUNING.defaultCloudContrast)))
		_update_physical_horizon_basis()
		_flora_sun_dir = _aerial_sun_dir
		_has_aerial_params = true
		_bind_lighting(sun)
		_push_aerial_params()
