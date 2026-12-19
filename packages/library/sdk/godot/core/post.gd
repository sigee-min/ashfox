class AshfoxPostGraph:
	const CONTRACT_VERSION := 1
	const MAX_EXTENT := 8192
	const LUMA_PYRAMID_SIZES := [64, 16, 4, 1]
	const AUTO_EXPOSURE_DEFAULTS := {"min_ev": -4.0, "max_ev": 4.0, "key_value": 0.18, "bright_speed": 1.8, "dark_speed": 0.6, "min_lum": 0.0001, "max_lum": 64.0, "vignette_weight": 0.35}
	const TIER_SPECS := {
		"ultra": {"enabled": true, "ssr_scale": 1.0, "ssr_steps": 40, "ssr_max_dist_m": 48.0, "gtao_dirs": 8, "gtao_steps": 4, "gtao_radius_m": 1.6, "gtao_power": 1.35, "bloom_mips": 5, "bloom_threshold": 0.72, "bloom_knee": 0.35, "bloom_intensity": 0.24, "history_alpha": 0.08, "jitter_frames": 32, "taa_alpha": 0.05, "extra_budget_mb": 144, "budget_mb": 160},
		"high": {"enabled": true, "ssr_scale": 0.5, "ssr_steps": 24, "ssr_max_dist_m": 32.0, "gtao_dirs": 6, "gtao_steps": 3, "gtao_radius_m": 1.4, "gtao_power": 1.3, "bloom_mips": 4, "bloom_threshold": 0.72, "bloom_knee": 0.35, "bloom_intensity": 0.22, "history_alpha": 0.1, "jitter_frames": 16, "taa_alpha": 0.08, "extra_budget_mb": 96, "budget_mb": 96},
		"balanced": {"enabled": true, "ssr_scale": 0.5, "ssr_steps": 12, "ssr_max_dist_m": 24.0, "gtao_dirs": 4, "gtao_steps": 2, "gtao_radius_m": 1.2, "gtao_power": 1.25, "bloom_mips": 3, "bloom_threshold": 0.75, "bloom_knee": 0.35, "bloom_intensity": 0.2, "history_alpha": 0.12, "jitter_frames": 8, "taa_alpha": 0.125, "extra_budget_mb": 64, "budget_mb": 64},
		"mobile": {"enabled": false, "ssr_scale": 0.0, "ssr_steps": 0, "ssr_max_dist_m": 0.0, "gtao_dirs": 0, "gtao_steps": 0, "gtao_radius_m": 0.0, "gtao_power": 1.0, "bloom_mips": 0, "bloom_threshold": 1.0, "bloom_knee": 0.2, "bloom_intensity": 0.0, "history_alpha": 0.0, "jitter_frames": 0, "taa_alpha": 1.0, "extra_budget_mb": 0, "budget_mb": 0},
	}

	var _tier: String = "high"
	var _width: int = 0
	var _height: int = 0
	var _frame_index: int = 0
	var _history_valid: bool = false
	var _exposure_valid: bool = false
	var _history_resets: int = 0
	var _target_allocs: int = 0
	var _world_key: String = ""
	var _disposed: bool = false
	var _targets: Dictionary = {}
	var _p2_producers: Dictionary = {}
	var _shader: Shader = null
	var _materials: Array[ShaderMaterial] = []

	func _init(tier: String = "high") -> void:
		_tier = tier if TIER_SPECS.has(tier) else "high"
		_shader = Shader.new()
		_shader.code = ASHFOX_POST_SHADER

	static func validate_frame_input(input: Dictionary) -> Dictionary:
		var diagnostics: Array[String] = []
		var version: int = int(input.get("version", CONTRACT_VERSION))
		if version != CONTRACT_VERSION:
			diagnostics.append("post.version: unsupported version %d" % version)
		var width: int = int(input.get("width", 0))
		var height: int = int(input.get("height", 0))
		if width <= 0 or width > MAX_EXTENT:
			diagnostics.append("post.extent: invalid width %d" % width)
		if height <= 0 or height > MAX_EXTENT:
			diagnostics.append("post.extent: invalid height %d" % height)
		var near_m: float = float(input.get("nearM", 0.0))
		var far_m: float = float(input.get("farM", 0.0))
		if not is_finite(near_m) or near_m <= 0.0:
			diagnostics.append("post.depth: invalid nearM")
		if not is_finite(far_m) or far_m <= near_m:
			diagnostics.append("post.depth: invalid farM")
		if not bool(input.get("linearColor", true)):
			diagnostics.append("post.color_space: scene radiance must be linear HDR")
		if str(input.get("normalSpace", "view")) != "view":
			diagnostics.append("post.normal_space: normal buffer must be view-space")
		var ev: float = float(input.get("exposureEv", 0.0))
		if not is_finite(ev):
			diagnostics.append("post.exposure: exposureEv must be finite")
		return {"ok": diagnostics.is_empty(), "diagnostics": diagnostics}

	static func estimate_transient_bytes(width: int, height: int, tier: String) -> int:
		var spec: Dictionary = TIER_SPECS.get(tier, TIER_SPECS["high"])
		if not bool(spec["enabled"]):
			return 0
		var w: int = maxi(1, width)
		var h: int = maxi(1, height)
		var hw: int = maxi(1, w / 2)
		var hh: int = maxi(1, h / 2)
		var sw: int = maxi(1, int(floor(float(w) * float(spec["ssr_scale"]))))
		var sh: int = maxi(1, int(floor(float(h) * float(spec["ssr_scale"]))))
		var total: int = w * h * 8 + w * h * 4 + hw * hh * 8 + sw * sh * (8 + 4 + 4 * 2 + 8 + 8 * 2)
		var bw: int = hw
		var bh: int = hh
		for _i in range(int(spec["bloom_mips"])):
			total += bw * bh * 8
			bw = maxi(1, bw / 2)
			bh = maxi(1, bh / 2)
		return total

	static func estimate_temporal_bytes(width: int, height: int, tier: String) -> int:
		var spec: Dictionary = TIER_SPECS.get(tier, TIER_SPECS["high"])
		if not bool(spec["enabled"]):
			return 0
		var w: int = maxi(1, width)
		var h: int = maxi(1, height)
		var sw: int = maxi(1, int(floor(float(w) * float(spec["ssr_scale"]))))
		var sh: int = maxi(1, int(floor(float(h) * float(spec["ssr_scale"]))))
		var total: int = sw * sh * 8 + w * h * 8 * 2 + 8 * 2
		for dim in LUMA_PYRAMID_SIZES:
			total += int(dim) * int(dim) * 4
		return total

	static func halton(index: int, base: int) -> float:
		var result: float = 0.0
		var f: float = 1.0 / float(base)
		var i: int = maxi(1, index)
		while i > 0:
			result += f * float(i % base)
			i = int(i / base)
			f /= float(base)
		return result

	static func jitter_offset_px(frame_index: int, sequence_length: int) -> Vector2:
		if sequence_length <= 0:
			return Vector2.ZERO
		var idx: int = ((frame_index % sequence_length) + sequence_length) % sequence_length + 1
		return Vector2(halton(idx, 2) - 0.5, halton(idx, 3) - 0.5)

	static func adapt_exposure_ev(current_ev: float, target_ev: float, dt_seconds: float, bright_speed: float = 1.8, dark_speed: float = 0.6, min_ev: float = -4.0, max_ev: float = 4.0) -> float:
		var dt: float = maxf(0.0, dt_seconds)
		var cur: float = clampf(current_ev, min_ev, max_ev)
		var tgt: float = clampf(target_ev, min_ev, max_ev)
		var speed: float = bright_speed if tgt < cur else dark_speed
		var alpha: float = 1.0 - exp(-speed * dt)
		return clampf(cur + (tgt - cur) * alpha, min_ev, max_ev)

	func set_world_key(world_key: String) -> void:
		if world_key != _world_key:
			_world_key = world_key
			reset_history()

	func next_jitter_uv(width: int, height: int) -> Vector2:
		var spec: Dictionary = TIER_SPECS[_tier]
		var frames: int = int(spec["jitter_frames"])
		if frames <= 0 or width <= 0 or height <= 0:
			return Vector2.ZERO
		var ofs: Vector2 = jitter_offset_px(_frame_index, frames)
		_frame_index = (_frame_index + 1) % frames
		return Vector2(ofs.x / float(width), ofs.y / float(height))

	func set_tier(tier: String) -> void:
		if _disposed or not TIER_SPECS.has(tier) or _tier == tier:
			return
		_tier = tier
		_release_targets()
		for p in _p2_producers.values():
			if p != null and p.has_method("set_tier"):
				p.set_tier(tier)
		reset_history()

	func reset_history() -> void:
		_history_valid = false
		_exposure_valid = false
		_frame_index = 0
		_history_resets += 1

	func ensure_targets(width: int, height: int) -> void:
		if _disposed or (_width == width and _height == height and not _targets.is_empty()):
			return
		_release_targets()
		_width = width
		_height = height
		_target_allocs += 1
		reset_history()
		var spec: Dictionary = TIER_SPECS[_tier]
		if not bool(spec["enabled"]):
			return
		var sw: int = maxi(1, int(floor(float(width) * float(spec["ssr_scale"]))))
		var sh: int = maxi(1, int(floor(float(height) * float(spec["ssr_scale"]))))
		_targets["gtao_a"] = _alloc_viewport(sw, sh)
		_targets["gtao_b"] = _alloc_viewport(sw, sh)
		_targets["history_a"] = _alloc_viewport(sw, sh)
		_targets["history_b"] = _alloc_viewport(sw, sh)
		_targets["taa_a"] = _alloc_viewport(width, height)
		_targets["taa_b"] = _alloc_viewport(width, height)
		_targets["exposure_a"] = _alloc_viewport(1, 1)
		_targets["exposure_b"] = _alloc_viewport(1, 1)
		_targets["luma_mips"] = []
		for dim in LUMA_PYRAMID_SIZES:
			_targets["luma_mips"].append(_alloc_viewport(int(dim), int(dim)))
		_targets["bloom_down"] = []
		_targets["bloom_up"] = []
		var bw: int = maxi(1, width / 2)
		var bh: int = maxi(1, height / 2)
		for _i in range(int(spec["bloom_mips"])):
			_targets["bloom_down"].append(_alloc_viewport(bw, bh))
			_targets["bloom_up"].append(_alloc_viewport(bw, bh))
			bw = maxi(1, bw / 2)
			bh = maxi(1, bh / 2)

	func configure_pass_material(pass_mode: int, uniforms: Dictionary) -> ShaderMaterial:
		while _materials.size() <= pass_mode:
			var mat := ShaderMaterial.new()
			mat.shader = _shader
			_materials.append(mat)
		var m := _materials[pass_mode]
		m.set_shader_parameter("u_pass_mode", pass_mode)
		for key in uniforms.keys():
			m.set_shader_parameter(key, uniforms[key])
		return m

	func _alloc_viewport(w: int, h: int) -> SubViewport:
		var vp := SubViewport.new()
		vp.size = Vector2i(w, h)
		vp.transparent_bg = true
		vp.render_target_update_mode = SubViewport.UPDATE_ONCE
		return vp

	func _release_targets() -> void:
		for key in _targets.keys():
			var val: Variant = _targets[key]
			if val is SubViewport:
				val.queue_free()
			elif val is Array:
				for item in val:
					if item is SubViewport:
						item.queue_free()
		_targets.clear()

	func attach_phase2_producers(producers: Dictionary) -> void:
		_p2_producers = producers

	func dispose() -> void:
		if _disposed:
			return
		_disposed = true
		for p in _p2_producers.values():
			if p != null and p.has_method("dispose"):
				p.dispose()
		_p2_producers.clear()
		_release_targets()
		_materials.clear()
		_shader = null
