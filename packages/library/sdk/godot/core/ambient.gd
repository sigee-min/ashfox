	var _vfx_presets: Dictionary
	var _vfx_bins := {}
	var _vfx_large := []
	var _vfx_layouts := {}
	var _vfx_nodes := {}
	var _vfx_texture: ImageTexture
	var _vfx_time := 0.0
	var _weather_time := 0.0
	var _vfx_stats := {}
	var _vfx_quad := QuadMesh.new()
	var _vfx_shaders := {}

	static func _vfx_position(p: Array) -> Vector3:
		return Vector3(p[0], p[1], p[2])

	static func _vfx_hash(seed_text: String, index: int) -> float:
		var h := 2166136261 ^ index
		var bytes := seed_text.to_utf16_buffer()
		for i in range(0, bytes.size(), 2):
			h = ((h ^ bytes.decode_u16(i)) * 16777619) & 0xffffffff
		h = ((h ^ (h >> 15)) * 2246822507) & 0xffffffff
		return float(h ^ (h >> 13)) / 4294967296.0

	# Eight RGBAF texels per emitter, 128 emitters per shader row. Bound staging
	# and upload separately to 256 MiB even on devices supporting larger images.
	const AMBIENT_MAX_BYTES := 268435456

	static func _ambient_limit() -> int:
		var device := RenderingServer.get_rendering_device()
		if device == null:
			return 4096
		return device.limit_get(RenderingDevice.LIMIT_MAX_TEXTURE_SIZE_2D)

	static func _ambient_rows(life: Dictionary, rows: Array, limit: int) -> String:
		var capacity := floori(limit / 8.0)
		if capacity >= 128:
			var row_bytes := 8 * 128 * 16
			capacity = 128 * mini(limit, floori(float(AMBIENT_MAX_BYTES) / row_bytes))
		var filters := {}
		var items: Array = life.get("ambientEmitters", [])
		for point in [true, false]:
			for item in items:
				if (item.shape == "point") != point or _retired_ambient(item, filters):
					continue
				if rows.size() >= capacity:
					return "worldState.life.ambientEmitters exceeds the RGBAF texture limit"
				rows.append(item)
		return ""

	func _index_ambient(life: Dictionary, rows: Array) -> void:
		_vfx_presets = life.get("ambientPresets", {})
		_vfx_quad.size = Vector2(2, 2)
		if rows.is_empty():
			return
		var image := Image.create(8 * mini(rows.size(), 128), ceili(rows.size() / 128.0), false, Image.FORMAT_RGBAF)
		for row in range(rows.size()):
			var item: Dictionary = rows[row]
			_pack_ambient(image, row, item, item.shape == "point")
		_vfx_texture = ImageTexture.create_from_image(image)

	static func _retired_ambient(item: Dictionary, filters: Dictionary) -> bool:
		var rule: Dictionary = AshfoxWorldWire.AMBIENT_RULES[item.preset].retirement
		if item.shape != rule.shape:
			return false
		if not filters.has(item.preset):
			var regex := RegEx.new()
			regex.compile(rule.pattern)
			filters[item.preset] = regex
		var filter_regex: RegEx = filters[item.preset]
		return filter_regex.search(item.seed) != null

	func _pack_ambient(image: Image, row: int, item: Dictionary, point: bool) -> void:
		var p: Dictionary = _vfx_presets[item.preset]
		var pos := _vfx_position(item.position if point else item.min)
		var span := Vector3.ONE * float(item.get("radius", 0.22)) if point else _vfx_position(item.max) - pos
		var speed: Dictionary = AshfoxWorldWire.AMBIENT_RULES[item.preset].motion
		var start := Color(p.colorStart).srgb_to_linear()
		var end := Color(p.colorEnd).srgb_to_linear()
		start.a = p.alphaStart
		end.a = p.alphaEnd
		var values := [
			Color(pos.x, pos.y, pos.z, PARTICLE_SHAPES.find(item.shape)),
			Color(span.x, span.y, span.z, _vfx_hash(item.seed, row)),
			Color(p.lifetime, p.sizeStart, p.sizeEnd, p.buoyancy),
			Color(p.drag, p.windCoupling * PARTICLE_WIND, p.curlStrength, p.emissiveGain),
			start, end, Color(speed.initSpeedY, speed.spreadSpeed, p.softFade, float(p.lit and _tier.ambientLit))
		]
		for i in range(values.size()):
			image.set_pixel((row % 128) * 8 + i, row >> 7, values[i])
		var scale := 1.0 if point else clampf(sqrt(maxf(1, span.x) * maxf(1, span.z) / 64.0), 1, 6)
		var count := clampi(roundi(p.spawnRate * p.lifetime * item.rateScale * scale), 1, 256 if point else 512)
		var bounds := AABB(pos, Vector3.ZERO if point else span)
		var entry := {"row":row, "bounds":bounds, "count":count, "mask":int(item.stageMask), "preset":item.preset, "key":p.sprite + ":" + p.blend}
		var first := _vfx_cell(bounds.position)
		var last := _vfx_cell(bounds.end)
		# Large authored surfaces must not expand into an unbounded grid.
		if last.x - first.x > 3 or last.y - first.y > 3:
			_vfx_large.append(entry)
			return
		for x in range(first.x, last.x + 1):
			for z in range(first.y, last.y + 1):
				var cell := Vector2i(x, z)
				if not _vfx_bins.has(cell):
					_vfx_bins[cell] = []
				_vfx_bins[cell].append(entry)

	func _vfx_cell(pos: Vector3) -> Vector2i:
		return Vector2i((Vector2(pos.x, pos.z) / float(_tier.ambientDistanceM)).floor())

	func _vfx_bucket(key: String, preset: Dictionary, weather: bool) -> MultiMeshInstance3D:
		if _vfx_nodes.has(key):
			return _vfx_nodes[key]
		var node := MultiMeshInstance3D.new()
		var mesh := MultiMesh.new()
		mesh.transform_format = MultiMesh.TRANSFORM_3D
		mesh.use_custom_data = true
		mesh.mesh = _vfx_quad
		node.multimesh = mesh
		node.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		var mat := ShaderMaterial.new()
		var variant: String = "weather" if weather else preset.blend
		if not _vfx_shaders.has(variant):
			var shader := Shader.new()
			shader.code = WEATHER_SOURCE if weather else PARTICLE_SOURCE.replace("blend_mix", "blend_add" if variant == "additive" else "blend_mix")
			_vfx_shaders[variant] = shader
		mat.shader = _vfx_shaders[variant]
		if not weather:
			_set_particle_param(mat, "emitters", _vfx_texture)
			_set_particle_param(mat, "sprite", PARTICLE_SPRITES.find(preset.sprite))
			_set_particle_param(mat, "additive", variant == "additive")
			_set_particle_param(mat, "soft", _tier.ambientSoft)
			_set_particle_param(mat, "near_fade", Vector2(PARTICLE_NEAR[0], PARTICLE_NEAR[1]))
			_set_particle_param(mat, "curl_frequency", PARTICLE_CURL)
			if _tier.ambientLit:
				_track_point_receiver(mat)
		node.material_override = mat
		root.add_child(node)
		_vfx_nodes[key] = node
		return node

	func _prepare_bucket(node: MultiMeshInstance3D, count: int, eye: Vector3) -> void:
		var mesh := node.multimesh
		if mesh.instance_count < count:
			mesh.instance_count = mini(_tier.ambientParticlesMax, nearest_po2(count))
			for i in range(mesh.instance_count):
				mesh.set_instance_transform(i, Transform3D.IDENTITY)
		mesh.visible_instance_count = count
		var radius := float(_tier.ambientDistanceM)
		node.custom_aabb = AABB(eye - Vector3.ONE * radius, Vector3.ONE * radius * 2.0)
		var mat := node.material_override as ShaderMaterial
		if mat.shader == _vfx_shaders.get("weather"):
			_set_particle_param(mat, "clock_s", _weather_time)
		else:
			_set_particle_param(mat, "clock_s", _vfx_time)
			_set_particle_param(mat, "wind", _weather_wind)
		node.visible = true

	func _ambient_demand(eye: Vector3, groups: Dictionary) -> Array:
		var cell := _vfx_cell(eye)
		var seen := {}
		var stage := int(PARTICLE_STAGES.get(active_time_stage, PARTICLE_STAGES.all))
		for x in range(-1, 2):
			for z in range(-1, 2):
				for entry in _vfx_bins.get(cell + Vector2i(x, z), []):
					_consider_ambient(entry, stage, eye, groups, seen)
		for entry in _vfx_large:
			_consider_ambient(entry, stage, eye, groups, seen)
		var demand := []
		for group in groups.values():
			demand.append(group.count)
		return demand

	func _consider_ambient(entry: Dictionary, stage: int, eye: Vector3, groups: Dictionary, seen: Dictionary) -> void:
		if seen.has(entry.row) or (entry.mask & stage) == 0:
			return
		seen[entry.row] = true
		var weather: String = AshfoxWorldWire.AMBIENT_RULES[entry.preset].weather
		if weather != "" and active_weather != weather:
			return
		var box: AABB = entry.bounds
		var distance := eye.distance_to(eye.clamp(box.position, box.end))
		var fade := 1.0 - smoothstep(_tier.ambientDistanceM * PARTICLE_FADE, _tier.ambientDistanceM, distance)
		if fade <= 0.0:
			return
		if not groups.has(entry.key):
			groups[entry.key] = {"preset":_vfx_presets[entry.preset], "rows":[], "count":0}
		var group: Dictionary = groups[entry.key]
		var count := maxi(1, roundi(entry.count * fade))
		group.rows.append(Vector3(entry.row, count, fade))
		group.count += count

	func _draw_ambient(key: String, group: Dictionary, count: int, eye: Vector3) -> void:
		var node := _vfx_bucket(key, group.preset, false)
		_prepare_bucket(node, count, eye)
		var old: Dictionary = _vfx_layouts.get(key, {})
		if old.get("count", 0) == count and old.rows == group.rows:
			return
		_vfx_layouts[key] = {"count":count, "rows":group.rows}
		var cursor := 0
		for row in group.rows:
			for i in range(mini(row.y, count - cursor)):
				node.multimesh.set_instance_custom_data(cursor, Color(row.x, i, row.z, 0))
				cursor += 1
			if cursor >= count:
				break

	func update_ambient(dt: float, camera_pos: Vector3) -> void:
		if _disposed or not root.is_inside_tree() or not is_finite(dt):
			return
		var eye := root.to_local(camera_pos)
		_vfx_time = fmod(_vfx_time + clampf(dt, 0, 1), 6300.0)
		_weather_time = fmod(_weather_time + clampf(dt, 0, 1), 3600.0)
		for node in _vfx_nodes.values():
			node.visible = false
		var plan := _draw_weather(eye)
		var groups := {}
		var counts := ParticleBudget.allocate(_ambient_demand(eye, groups), plan[2], plan[3])
		var particles: int = plan[0] + plan[1]
		var draws := int(plan[0] > 0) + int(plan[1] > 0)
		var i := 0
		for key in groups:
			var count: int = counts[i]
			if count > 0:
				_draw_ambient(key, groups[key], count, eye)
				particles += count
				draws += 1
			i += 1
		_update_volume()
		_vfx_stats = {"particles":particles, "drawCalls":draws, "precipitation":plan[0], "splashes":plan[1]}

	func ambient_stats() -> Dictionary:
		var stats := _vfx_stats.duplicate()
		stats.volumeDispatches = _volume.dispatches() if _volume != null else 0
		return stats

	func _dispose_ambient() -> void:
		_detach_volume()
		_vfx_bins.clear()
		_vfx_layouts.clear()
		_vfx_large.clear()
		_vfx_nodes.clear()
		_vfx_shaders.clear()
		_vfx_texture = null
		_columns = null
		_column_pixels = null
		_column_heights.clear()
		_column_changes.clear()
		_column_extremes.clear()
		_vfx_stats.clear()
