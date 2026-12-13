	const COLUMN_RES := 64
	const COLUMN_SPAN := 32.0
	const COLUMN_STEP := COLUMN_SPAN / COLUMN_RES
	var _columns: ImageTexture
	var _columns_dirty := true
	var _column_origin := Vector2.ZERO
	var _column_range := Vector2.ZERO

	func _column_height(x: float, z: float) -> float:
		var ground = _sample_surface_height(x, z)
		var top: float = ground if ground != null else -INF
		var half_size := float(manifest["size"]) * 0.5
		var grid := _shelter_grid(floori((x + half_size) / manifest.chunkSize), floori((z + half_size) / manifest.chunkSize))
		if grid.is_empty():
			return top
		var i := floori((x - grid.minX) / grid.cellSize)
		var j := floori((z - grid.minZ) / grid.cellSize)
		if i < 0 or i >= grid.cols or j < 0 or j >= grid.rows:
			return top
		return maxf(top, grid.maxTopY[j * grid.cols + i])

	static func _column_slope(a: float, b: float) -> float:
		return absf(a - b) * 0.5 if is_finite(a) and is_finite(b) else 0.0

	func _pack_columns(heights: PackedFloat32Array) -> Image:
		var image := Image.create(COLUMN_RES, COLUMN_RES, false, Image.FORMAT_RGBA8)
		for z in range(COLUMN_RES):
			for x in range(COLUMN_RES):
				var i := z * COLUMN_RES + x
				var h := heights[i]
				if not is_finite(h):
					continue
				var dx := _column_slope(heights[i-1] if x > 0 else h, heights[i+1] if x+1 < COLUMN_RES else h)
				var dz := _column_slope(heights[i-COLUMN_RES] if z > 0 else h, heights[i+COLUMN_RES] if z+1 < COLUMN_RES else h)
				var code := roundi((h - _column_range.x) / _column_range.y * 65535.0)
				image.set_pixel(x, z, Color8(code >> 8, code & 255, 255 if maxf(dx, dz) <= 0.75 else 0, 255))
		return image

	func _sync_columns(eye: Vector3) -> void:
		var origin := (Vector2(eye.x, eye.z) / COLUMN_STEP).floor() * COLUMN_STEP - Vector2.ONE * COLUMN_SPAN * 0.5
		if origin == _column_origin and not _columns_dirty:
			return
		_column_origin = origin
		_columns_dirty = false
		var heights := PackedFloat32Array()
		heights.resize(COLUMN_RES * COLUMN_RES)
		var low := float(manifest.heightMin)
		var high := float(manifest.heightMax)
		for z in range(COLUMN_RES):
			for x in range(COLUMN_RES):
				var h := _column_height(origin.x + (x + 0.5) * COLUMN_STEP, origin.y + (z + 0.5) * COLUMN_STEP)
				heights[z * COLUMN_RES + x] = h
				if is_finite(h):
					low = minf(low, h)
					high = maxf(high, h)
		_column_range = Vector2(low, maxf(1.0, high - low))
		var image := _pack_columns(heights)
		if _columns == null:
			_columns = ImageTexture.create_from_image(image)
		else:
			_columns.update(image)

	func _weather_layer(kind: String, count: int, intensity: float, eye: Vector3) -> void:
		var p: Dictionary = _vfx_presets[kind]
		var node := _vfx_bucket(kind, p, true)
		_prepare_bucket(node, count, eye)
		var mat := node.material_override as ShaderMaterial
		var rain := kind == "rain"
		var size := Vector2.ONE * float(p.sizeStart)
		if rain:
			size = Vector2(maxf(0.012, p.sizeStart * 0.45), 0.55)
		elif kind == "splash":
			size = Vector2(1, 0.72) * maxf(0.08, p.sizeStart * 1.4)
		var color := Color(p.colorStart).srgb_to_linear()
		var sky: Color = {"night":Color(0.22,0.26,0.36), "dawn":Color(0.95,0.82,0.74), "golden_hour":Color(1,0.8,0.58)}.get(active_time_stage, Color.WHITE)
		if _has_aerial_params:
			sky = sky.lerp(_aerial_sky_color.srgb_to_linear() * maxf(0.3, sky.get_luminance()), 0.45)
		color *= sky
		color.a = p.alphaStart * intensity
		_set_particle_param(mat, "mode", ["rain", "snow", "splash"].find(kind))
		_set_particle_param(mat, "tint", color)
		_set_particle_param(mat, "half_size", size)
		_set_particle_param(mat, "origin", eye - Vector3(15, 6, 15))
		_set_particle_param(mat, "velocity", Vector3(_weather_wind.x * p.windCoupling, minf(-6.0 if rain else -0.6, p.buoyancy), _weather_wind.y * p.windCoupling))
		_set_particle_param(mat, "curl", p.curlStrength)
		_set_particle_param(mat, "columns", _columns)
		_set_particle_param(mat, "map_bounds", Vector4(_column_origin.x, _column_origin.y, _column_range.x, _column_range.y))
		_set_particle_param(mat, "span", COLUMN_SPAN)

	func _draw_weather(eye: Vector3) -> Array:
		var rain := _wet_rain_intensity >= _snow
		if _precip_kind == "snow" and _snow > 0.0001:
			rain = false
		elif _precip_kind == "rain" and _wet_rain_intensity > 0.0001:
			rain = true
		var intensity := _wet_rain_intensity if rain else _snow
		var kind := "rain" if rain else "snow"
		if not _vfx_presets.has(kind):
			intensity = 0.0
		var plan := ParticleBudget.reserve(_tier, intensity, rain and _vfx_presets.has("splash"))
		if plan[0] > 0:
			_sync_columns(eye)
			_weather_layer(kind, plan[0], intensity, eye)
		if plan[1] > 0:
			_weather_layer("splash", plan[1], intensity, eye)
		return plan
