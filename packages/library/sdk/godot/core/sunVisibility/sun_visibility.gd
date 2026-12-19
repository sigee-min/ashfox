class AshfoxSunVisibility:
	## Canonical Godot 4 mirror of packages/library/sdk/spec/sunVisibility/index.ts (#3048 Track B).
	## Units: SI metres, radians, seconds, and linear radiance.

	const DEFAULT_ANGULAR_RADIUS_RAD := 0.00465
	const MIN_ANGULAR_RADIUS_RAD := 0.0005
	const MAX_ANGULAR_RADIUS_RAD := 0.05
	const MIN_PENUMBRA_M := 0.01
	const MAX_PENUMBRA_M := 2.5
	const MIN_PENUMBRA_TEXELS := 0.65
	const BIAS_SCALE := 0.85
	const NORMAL_BIAS_TEXELS := 1.1
	const SHAFT_ANISOTROPY_G := 0.72
	const SHAFT_EXTINCTION := 0.008
	const SHAFT_MAX_DIST_M := 140.0
	const DEPTH_REJECT_SIGMA_M := 0.35
	const CLOUD_ALT_MIN_M := 60.0
	const CLOUD_ALT_MAX_M := 1200.0
	const CLOUD_REF_ALT_M := 220.0
	const WIND_BASE_DIR_X := 0.82
	const WIND_BASE_DIR_Z := 0.57
	const CLOUD_DRIFT_0 := Vector2(0.009, 0.0035)
	const CLOUD_DRIFT_1 := Vector2(0.015, 0.0055)
	const CLOUD_DRIFT_2 := Vector2(0.024, 0.007)

	const TIERS := {
		"balanced": {
			"blocker_taps": 4,
			"filter_taps": 8,
			"shaft_steps": 8,
			"shaft_scale": 0.5,
			"depth_atlas_scale": 0.5,
			"max_penumbra_texels": 6.0,
			"cloud_layers": 2,
		},
		"high": {
			"blocker_taps": 8,
			"filter_taps": 12,
			"shaft_steps": 12,
			"shaft_scale": 0.5,
			"depth_atlas_scale": 0.5,
			"max_penumbra_texels": 8.0,
			"cloud_layers": 2,
		},
		"ultra": {
			"blocker_taps": 12,
			"filter_taps": 16,
			"shaft_steps": 16,
			"shaft_scale": 0.5,
			"depth_atlas_scale": 0.5,
			"max_penumbra_texels": 12.0,
			"cloud_layers": 3,
		},
		"mobile": {
			"blocker_taps": 0,
			"filter_taps": 0,
			"shaft_steps": 0,
			"shaft_scale": 0.0,
			"depth_atlas_scale": 0.0,
			"max_penumbra_texels": 0.0,
			"cloud_layers": 1,
		},
	}

	static func get_tier(tier: String) -> Dictionary:
		assert(TIERS.has(tier), "sunVisibility: unknown quality tier '%s'" % tier)
		return TIERS[tier]

	static func _require_bounded(name: String, value: float, lo: float, hi: float) -> float:
		assert(is_finite(value) and value >= lo and value <= hi, "sunVisibility: '%s' out of range" % name)
		return value

	static func validate_config(input: Dictionary) -> Dictionary:
		var tier := String(input.get("tier", ""))
		assert(TIERS.has(tier), "sunVisibility: unknown quality tier '%s'" % tier)
		return {
			"tier": tier,
			"solar_angular_radius_rad": _require_bounded(
				"solarAngularRadiusRad",
				float(input.get("solarAngularRadiusRad", DEFAULT_ANGULAR_RADIUS_RAD)),
				MIN_ANGULAR_RADIUS_RAD,
				MAX_ANGULAR_RADIUS_RAD
			),
			"max_penumbra_m": _require_bounded(
				"maxPenumbraM",
				float(input.get("maxPenumbraM", MAX_PENUMBRA_M)),
				MIN_PENUMBRA_M,
				16.0
			),
			"shaft_extinction": _require_bounded(
				"shaftExtinction",
				float(input.get("shaftExtinction", SHAFT_EXTINCTION)),
				0.0,
				1.0
			),
			"shaft_anisotropy_g": _require_bounded(
				"shaftAnisotropyG",
				float(input.get("shaftAnisotropyG", SHAFT_ANISOTROPY_G)),
				-0.95,
				0.95
			),
			"shaft_max_dist_m": _require_bounded(
				"shaftMaxDistM",
				float(input.get("shaftMaxDistM", SHAFT_MAX_DIST_M)),
				1.0,
				500.0
			),
			"depth_reject_sigma_m": _require_bounded(
				"depthRejectSigmaM",
				float(input.get("depthRejectSigmaM", DEPTH_REJECT_SIGMA_M)),
				0.001,
				10.0
			),
			"cloud_altitude_m": _require_bounded(
				"cloudAltitudeM",
				float(input.get("cloudAltitudeM", CLOUD_REF_ALT_M)),
				CLOUD_ALT_MIN_M,
				CLOUD_ALT_MAX_M
			),
			"cloud_coverage": _require_bounded("cloudCoverage", float(input.get("cloudCoverage", 0.0)), 0.0, 1.0),
			"cloud_density": _require_bounded("cloudDensity", float(input.get("cloudDensity", 0.0)), 0.0, 10.0),
			"storm": _require_bounded("storm", float(input.get("storm", 0.0)), 0.0, 1.0),
			"wind_scale_x": _require_bounded("windScaleX", float(input.get("windScaleX", 1.0)), -64.0, 64.0),
			"wind_scale_z": _require_bounded("windScaleZ", float(input.get("windScaleZ", 1.0)), -64.0, 64.0),
			"clock_s": _require_bounded("clockS", float(input.get("clockS", 0.0)), -1e7, 1e7),
		}

	static func cascade_depth_bias(texel_width_m: float, depth_span_m: float, bias_scale := BIAS_SCALE) -> float:
		var span := maxf(depth_span_m, 0.001)
		return maxf(0.00005, (maxf(texel_width_m, 0.0) * bias_scale) / span)

	static func linearize_ortho_depth(depth_01: float, near_m: float, far_m: float) -> float:
		return near_m + clampf(depth_01, 0.0, 1.0) * maxf(far_m - near_m, 0.0)

	static func linear_penumbra_meters(blocker_dist_m: float, receiver_dist_m: float, angular_radius_rad: float, max_penumbra_m := MAX_PENUMBRA_M) -> float:
		var gap := maxf(0.0, receiver_dist_m - blocker_dist_m)
		return clampf(gap * tan(angular_radius_rad), 0.0, max_penumbra_m)

	static func cascade_penumbra_uv(penumbra_m: float, ortho_width_m: float, texel_size: float, min_texels: float, max_texels: float) -> float:
		var safe_width := maxf(ortho_width_m, 0.001)
		return clampf(maxf(0.0, penumbra_m) / safe_width, min_texels * texel_size, max_texels * texel_size)

	static func _fract(v: float) -> float:
		return v - floor(v)

	static func _smoothstep(e0: float, e1: float, x: float) -> float:
		var t := clampf((x - e0) / (e1 - e0), 0.0, 1.0)
		return t * t * (3.0 - 2.0 * t)

	static func cloud_hash21(p: Vector2) -> float:
		var x := _fract(p.x * 0.1031)
		var y := _fract(p.y * 0.1031)
		var z := _fract(p.x * 0.1031)
		var d := x * (y + 33.33) + y * (z + 33.33) + z * (x + 33.33)
		x += d
		y += d
		z += d
		return _fract((x + y) * z)

	static func cloud_value_noise(p: Vector2) -> float:
		var ix := floor(p.x)
		var iy := floor(p.y)
		var fx := p.x - ix
		var fy := p.y - iy
		var ux := fx * fx * (3.0 - 2.0 * fx)
		var uy := fy * fy * (3.0 - 2.0 * fy)
		var a := cloud_hash21(Vector2(ix, iy))
		var b := cloud_hash21(Vector2(ix + 1.0, iy))
		var c := cloud_hash21(Vector2(ix, iy + 1.0))
		var d := cloud_hash21(Vector2(ix + 1.0, iy + 1.0))
		return lerpf(lerpf(a, b, ux), lerpf(c, d, ux), uy)

	static func cloud_fbm3(p: Vector2) -> float:
		var s := 0.55 * cloud_value_noise(p)
		var q := Vector2(0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y) * 2.04 + Vector2(13.7, 7.3)
		s += 0.30 * cloud_value_noise(q)
		q = Vector2(0.8 * q.x - 0.6 * q.y, 0.6 * q.x + 0.8 * q.y) * 2.03 + Vector2(5.1, 19.4)
		s += 0.15 * cloud_value_noise(q)
		return s

	static func cloud_shadow_uv(world_pos: Vector3, sun_dir: Vector3, cloud_alt_m: float, layer_scale: Vector2, drift_rate: Vector2, offset: Vector2, clock_s: float, wind_scale: Vector2) -> Vector2:
		var alt_scale := clampf(cloud_alt_m, CLOUD_ALT_MIN_M, CLOUD_ALT_MAX_M) / CLOUD_REF_ALT_M
		var sy := maxf(sun_dir.y, 0.08)
		var dist := maxf(0.0, cloud_alt_m - world_pos.y) / sy
		var hit := Vector2(world_pos.x + sun_dir.x * dist, world_pos.z + sun_dir.z * dist)
		var dir_xz := hit / (maxf(cloud_alt_m, 1.0) * 1.15)
		return dir_xz * (layer_scale / alt_scale) + clock_s * drift_rate * wind_scale + offset

	static func cloud_shadow_transmittance(world_pos: Vector3, sun_dir: Vector3, cloud_alt_m: float, coverage: float, density: float, storm: float, clock_s: float, wind_scale: Vector2, layer_count: int) -> float:
		var s := clampf(storm, 0.0, 1.0)
		var eff_cover := lerpf(coverage, maxf(coverage, 0.88), s)
		var eff_density := maxf(density, 0.0) * (1.0 + s * 0.95)
		if sun_dir.y <= 0.01 or eff_cover <= 0.001 or eff_density <= 0.001 or layer_count <= 0:
			return 1.0
		var one_minus_a := 1.0
		var uv0 := cloud_shadow_uv(world_pos, sun_dir, cloud_alt_m, Vector2(0.42, 0.42), CLOUD_DRIFT_0, Vector2.ZERO, clock_s, wind_scale)
		var thr0 := 0.66 - eff_cover * 0.42
		var d0 := _smoothstep(thr0, thr0 + 0.14, cloud_fbm3(uv0))
		one_minus_a *= 1.0 - (1.0 - exp(-d0 * eff_density * 1.65))
		if layer_count >= 2:
			var uv1 := cloud_shadow_uv(world_pos, sun_dir, cloud_alt_m * 1.65, Vector2(0.72 / 1.65, 0.72 / 1.65), CLOUD_DRIFT_1, Vector2(3.7, -2.1), clock_s, wind_scale)
			var thr1 := 0.69 - eff_cover * 0.36
			var d1 := _smoothstep(thr1, thr1 + 0.16, cloud_fbm3(uv1))
			one_minus_a *= 1.0 - (1.0 - exp(-d1 * eff_density * 1.02))
		if layer_count >= 3:
			var uv2 := cloud_shadow_uv(world_pos, sun_dir, cloud_alt_m * 2.8, Vector2(1.45 / 2.8, 0.55 / 2.8), CLOUD_DRIFT_2, Vector2(-5.3, 4.1), clock_s, wind_scale)
			var thr2 := 0.72 - eff_cover * 0.30
			var d2 := _smoothstep(thr2, thr2 + 0.18, cloud_fbm3(uv2))
			one_minus_a *= 1.0 - (1.0 - exp(-d2 * eff_density * 0.52))
		var horizon_fade := _smoothstep(0.01, 0.14, sun_dir.y)
		var alpha := clampf(1.0 - one_minus_a, 0.0, 0.92) * horizon_fade
		return clampf(1.0 - alpha * 0.72, 0.0, 1.0)

	static func henyey_greenstein_phase(cos_theta: float, g: float) -> float:
		var c := clampf(cos_theta, -1.0, 1.0)
		var gg := clampf(g, -0.95, 0.95)
		var g2 := gg * gg
		return (1.0 - g2) / (12.566370614359172 * pow(maxf(1.0 + g2 - 2.0 * gg * c, 0.0001), 1.5))

	static func shaft_step(sun_vis: float, cloud_trans: float, phase: float, extinction: float, step_len_m: float, view_trans: float) -> Vector2:
		var step_ext := maxf(extinction, 0.0) * maxf(step_len_m, 0.0)
		var step_trans := exp(-step_ext)
		var scatter := view_trans * clampf(sun_vis, 0.0, 1.0) * clampf(cloud_trans, 0.0, 1.0) * maxf(phase, 0.0) * (1.0 - step_trans)
		return Vector2(scatter, view_trans * step_trans)

	static func bilateral_depth_weight(center_depth_m: float, sample_depth_m: float, sigma_m := DEPTH_REJECT_SIGMA_M) -> float:
		var diff := absf(sample_depth_m - center_depth_m)
		var s := maxf(sigma_m, 0.0001)
		var r := diff / s
		return exp(-r * r * 0.5)
