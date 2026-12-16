	# @ashfox:weather-grid
	const COLUMN_STEP := COLUMN_SPAN / COLUMN_RES
	var _columns: ImageTexture
	var _column_pixels: Image
	var _column_heights := PackedFloat32Array()
	var _column_window := Rect2i()
	var _column_changes := {}
	var _column_regions := []
	var _column_extremes := {}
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

	# All rectangles use half-metre sample coordinates, with exclusive ends.
	func _invalidate_columns(cx: int, cz: int) -> void:
		if _columns == null:
			return
		var half_size := float(manifest["size"]) * 0.5
		var span := float(manifest.chunkSize)
		var x := ceili((cx * span - half_size) / COLUMN_STEP - 0.5)
		var z := ceili((cz * span - half_size) / COLUMN_STEP - 0.5)
		var end_x := ceili(((cx + 1) * span - half_size) / COLUMN_STEP - 0.5)
		var end_z := ceili(((cz + 1) * span - half_size) / COLUMN_STEP - 0.5)
		var region := _column_window.intersection(Rect2i(x, z, end_x - x, end_z - z))
		if region.has_area():
			_column_changes[region] = true

	# A world sample keeps its slot while it overlaps the next window.
	static func _column_slot(x: int, z: int) -> int:
		return posmod(z, COLUMN_RES) * COLUMN_RES + posmod(x, COLUMN_RES)

	func _read_columns(region: Rect2i) -> void:
		for z in range(region.position.y, region.end.y):
			for x in range(region.position.x, region.end.x):
				var slot := _column_slot(x, z)
				var h := _column_height((x + 0.5) * COLUMN_STEP, (z + 0.5) * COLUMN_STEP)
				_column_heights[slot] = h
				# Preserve the original double precision bounds before float32 packing.
				if is_finite(h) and (h < manifest.heightMin or h > manifest.heightMax):
					_column_extremes[slot] = h
				else:
					_column_extremes.erase(slot)

	func _column_bounds() -> Vector2:
		var low := float(manifest.heightMin)
		var high := float(manifest.heightMax)
		for slot in _column_extremes:
			var h: float = _column_extremes[slot]
			low = minf(low, h)
			high = maxf(high, h)
		return Vector2(low, maxf(1.0, high - low))

	func _column_pixel(x: int, z: int) -> Color:
		var h := _column_heights[_column_slot(x, z)]
		if not is_finite(h):
			return Color8(0, 0, 0, 0)
		var left := maxi(x - 1, _column_window.position.x)
		var right := mini(x + 1, _column_window.end.x - 1)
		var top := maxi(z - 1, _column_window.position.y)
		var bottom := mini(z + 1, _column_window.end.y - 1)
		var dx := _column_slope(_column_heights[_column_slot(left, z)], _column_heights[_column_slot(right, z)])
		var dz := _column_slope(_column_heights[_column_slot(x, top)], _column_heights[_column_slot(x, bottom)])
		var code := roundi((h - _column_range.x) / _column_range.y * 65535.0)
		var flat := 255 if maxf(dx, dz) <= COLUMN_SLOPE else 0
		return Color8(code >> 8, code & 255, flat, 255)

	func _pack_columns(region: Rect2i) -> void:
		for z in range(region.position.y, region.end.y):
			for x in range(region.position.x, region.end.x):
				_column_pixels.set_pixel(x - _column_window.position.x, z - _column_window.position.y, _column_pixel(x, z))

	func _exposed_columns(window: Rect2i, overlap: Rect2i) -> Array:
		var regions := _column_regions
		regions.clear()
		if not overlap.has_area():
			regions.append(window)
			return regions
		var x := window.position.x
		var z := window.position.y
		if overlap.size.x < COLUMN_RES:
			var start_x := x if x < overlap.position.x else overlap.end.x
			regions.append(Rect2i(start_x, z, COLUMN_RES - overlap.size.x, COLUMN_RES))
		if overlap.size.y < COLUMN_RES:
			var start_z := z if z < overlap.position.y else overlap.end.y
			regions.append(Rect2i(overlap.position.x, start_z, overlap.size.x, COLUMN_RES - overlap.size.y))
		return regions

	func _refresh_columns(window: Rect2i) -> void:
		var previous := _column_window
		var overlap := window.intersection(previous)
		var regions := _exposed_columns(window, overlap)
		for changed in _column_changes:
			var local := overlap.intersection(changed)
			if local.has_area():
				regions.append(local)
		_column_changes.clear()
		_column_window = window
		for region in regions:
			_read_columns(region)
		var bounds := _column_bounds()
		if not overlap.has_area() or bounds != _column_range:
			_column_range = bounds
			_pack_columns(window)
			return
		var x := window.position.x
		var z := window.position.y
		if previous != window:
			var source := Rect2i(overlap.position - previous.position, overlap.size)
			var saved := _column_pixels.get_region(source)
			_column_pixels.blit_rect(saved, Rect2i(Vector2i.ZERO, overlap.size), overlap.position - window.position)
			# The trailing edge lost a neighbour even though its own heights survived.
			if previous.position.x != x:
				var edge_x := x if previous.position.x < x else window.end.x - 1
				_pack_columns(Rect2i(edge_x, z, 1, COLUMN_RES))
			if previous.position.y != z:
				var edge_z := z if previous.position.y < z else window.end.y - 1
				_pack_columns(Rect2i(x, edge_z, COLUMN_RES, 1))
		for region in regions:
			_pack_columns(window.intersection(region.grow(1)))

	func _sync_columns(eye: Vector3) -> void:
		var origin := (Vector2(eye.x, eye.z) / COLUMN_STEP).floor() * COLUMN_STEP - Vector2.ONE * COLUMN_SPAN * 0.5
		if _columns != null and origin == _column_origin and _column_changes.is_empty():
			return
		_column_origin = origin
		if _columns == null:
			_column_heights.resize(COLUMN_RES * COLUMN_RES)
			_column_pixels = Image.create(COLUMN_RES, COLUMN_RES, false, Image.FORMAT_RGBA8)
		_refresh_columns(Rect2i(Vector2i(origin / COLUMN_STEP), Vector2i(COLUMN_RES, COLUMN_RES)))
		if _columns == null:
			_columns = ImageTexture.create_from_image(_column_pixels)
		else:
			_columns.update(_column_pixels)

	const WEATHER_LAYERS := ["rain", "snow", "splash"]

	func _weather_layer(kind: String, count: int, intensity: float, eye: Vector3) -> void:
		var p: Dictionary = _weather_effects[kind]
		var w := WEATHER_TUNING
		var node := _vfx_bucket(kind, p, true)
		_prepare_bucket(node, count, eye)
		var mat := node.material_override as ShaderMaterial
		var rain := kind == "rain"
		var size := Vector2.ONE * float(p.sizeStart)
		if rain:
			size = Vector2(maxf(w.rainMinWidth, p.sizeStart * w.rainWidthScale), w.rainHeight)
		elif kind == "splash":
			size = Vector2(1, w.splashAspect) * maxf(w.splashMinWidth, p.sizeStart * w.splashWidthScale)
		var color := Color(p.colorStart).srgb_to_linear()
		var rgb: Array = w.skyTintNightRgb if active_time_stage == "night" else (w.skyTintDawnRgb if active_time_stage == "dawn" else (w.skyTintGoldenHourRgb if active_time_stage == "golden_hour" else []))
		var sky := Color.WHITE if rgb.is_empty() else Color(rgb[0], rgb[1], rgb[2])
		if _has_aerial_params:
			sky = sky.lerp(_aerial_sky_color.srgb_to_linear() * maxf(w.skyTintMinLuma, sky.get_luminance()), w.skyTintMix)
		color *= sky
		color.a = p.alphaStart * intensity
		_set_particle_param(mat, "mode", WEATHER_LAYERS.find("snow" if kind == "ash" else kind))
		_set_particle_param(mat, "tint", color)
		_set_particle_param(mat, "half_size", size)
		var volume_size := Vector3(WEATHER_WIDTH, WEATHER_HEIGHT, WEATHER_WIDTH)
		_set_particle_param(mat, "volume_size", volume_size)
		_set_particle_param(mat, "origin", eye - Vector3(volume_size.x * 0.5, WEATHER_BELOW, volume_size.z * 0.5))
		_set_particle_param(mat, "velocity", Vector3(_weather_wind.x * p.windCoupling, minf(w.rainMaxBuoyancy if rain else w.snowMaxBuoyancy, p.buoyancy), _weather_wind.y * p.windCoupling))
		_set_particle_param(mat, "curl", p.curlStrength)
		_set_particle_param(mat, "columns", _columns)
		_set_particle_param(mat, "map_bounds", Vector4(_column_origin.x, _column_origin.y, _column_range.x, _column_range.y))
		_set_particle_param(mat, "span", COLUMN_SPAN)

	func _draw_weather(eye: Vector3) -> Vector4i:
		var rain := _drops >= _snow
		if _precip_kind == _dry_kind and _snow > AMBIENT_TUNING.intensityEpsilon:
			rain = false
		elif _precip_kind == "rain" and _drops > AMBIENT_TUNING.intensityEpsilon:
			rain = true
		var intensity := _drops if rain else _snow
		var kind := "rain" if rain else _dry_kind
		if not _weather_effects.has(kind):
			intensity = 0.0
		var plan := ParticleBudget.reserve(_tier, intensity, _impacts.has(kind))
		if plan[0] > 0:
			_sync_columns(eye)
			_weather_layer(kind, plan[0], intensity, eye)
		if plan[1] > 0:
			_weather_effects["splash"] = _impacts[kind]
			_weather_layer("splash", plan[1], intensity, eye)
		return plan
