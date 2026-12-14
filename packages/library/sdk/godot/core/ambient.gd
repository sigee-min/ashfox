	var _vfx_presets: Dictionary
	var _weather_effects := {}
	var _vfx_bins := {}
	var _vfx_entries := []
	var _vfx_bucket_presets := {}
	var _vfx_camera := Vector3.ZERO
	var _vfx_streams := []
	var _vfx_groups := {}
	var _vfx_active := {}
	var _vfx_budget := {"particles":0, "draws":0}
	const NO_EMITTER := {}
	const NO_ROWS := []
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
		var state: Dictionary = manifest.get("worldState", {})
		for w in state.get("weatherPresets", []):
			var id = w.get("precipPreset")
			if id != null and _vfx_presets.has(id):
				_weather_effects[w.precipKind] = _vfx_presets[id]
		_vfx_quad.size = Vector2(2, 2)
		if rows.is_empty():
			return
		var image := Image.create(8 * mini(rows.size(), 128), ceili(rows.size() / 128.0), false, Image.FORMAT_RGBAF)
		for row in range(rows.size()):
			var item: Dictionary = rows[row]
			_pack_ambient(image, row, item, item.shape == "point")
		_vfx_texture = ImageTexture.create_from_image(image)

	static func _retired_ambient(item: Dictionary, filters: Dictionary) -> bool:
		if not AshfoxWorldWire.AMBIENT_RULES.has(item.preset):
			return false
		var rule: Dictionary = AshfoxWorldWire.AMBIENT_RULES[item.preset].retirement
		if item.shape != rule.shape:
			return false
		if not filters.has(item.preset):
			var regex := RegEx.new()
			regex.compile(rule.pattern)
			filters[item.preset] = regex
		var filter_regex: RegEx = filters[item.preset]
		return filter_regex.search(item.seed) != null

	static func _ambient_lit(preset: Dictionary) -> bool:
		return preset.lit and preset.blend != "additive"

	func _pack_ambient(image: Image, row: int, item: Dictionary, point: bool) -> void:
		var p: Dictionary = _vfx_presets[item.preset]
		var pos := _vfx_position(item.position if point else item.min)
		var span := Vector3.ONE * float(item.get("radius", AMBIENT_TUNING.pointRadiusM)) if point else _vfx_position(item.max) - pos
		var speed: Dictionary = p
		if not p.has("initSpeedY"):
			speed = AshfoxWorldWire.AMBIENT_RULES[item.preset].motion
		var start := Color(p.colorStart).srgb_to_linear()
		var end := Color(p.colorEnd).srgb_to_linear()
		start.a = p.alphaStart
		end.a = p.alphaEnd
		var values := [
			Color(pos.x, pos.y, pos.z, PARTICLE_SHAPES.find(item.shape)),
			Color(span.x, span.y, span.z, _vfx_hash(item.seed, row)),
			Color(p.lifetime, p.sizeStart, p.sizeEnd, p.buoyancy),
			Color(p.drag, p.windCoupling * PARTICLE_WIND, p.curlStrength, p.emissiveGain),
			start, end, Color(speed.initSpeedY, speed.spreadSpeed, p.softFade, 0.0)
		]
		for i in range(values.size()):
			image.set_pixel((row % 128) * 8 + i, row >> 7, values[i])
		var scale := 1.0 if point else clampf(sqrt(maxf(1, span.x) * maxf(1, span.z) / AMBIENT_TUNING.volumeAreaM2), AMBIENT_TUNING.volumeScaleMin, AMBIENT_TUNING.volumeScaleMax)
		var cap: int = AMBIENT_TUNING.pointParticleCap if point else AMBIENT_TUNING.volumeParticleCap
		var count := clampi(roundi(p.spawnRate * p.lifetime * item.rateScale * scale), 1, cap)
		var bounds := AABB(pos, Vector3.ZERO if point else span)
		var lighting := ":lit" if _ambient_lit(p) else ":unlit"
		var entry := {"row":row, "bounds":bounds, "count":count, "mask":int(item.stageMask), "preset":item.preset, "key":p.sprite + ":" + p.blend + lighting}
		if not _vfx_groups.has(entry.key):
			_vfx_groups[entry.key] = {"preset":p, "rows":[], "previous":[], "count":0, "buffer":PackedFloat32Array()}
		_vfx_entries.append(entry)
		_index_bounds(entry, bounds)

	# Pad by the visibility radius once. Each emitter occupies at most four
	# cells at one scale, so each eye finds it at most once.
	func _index_bounds(entry: Dictionary, bounds: AABB) -> void:
		var radius := float(_tier.ambientDistanceM)
		var width := radius * 2.0
		var reach := maxf(bounds.size.x, bounds.size.z) + width
		while width < reach:
			width = width * 2.0
		if not _vfx_bins.has(width):
			_vfx_bins[width] = {}
			_vfx_streams.append({"width":width, "entries":NO_ROWS, "cursor":0})
		var bins: Dictionary = _vfx_bins[width]
		var first := _vfx_cell(bounds.position, width, -radius)
		var last := _vfx_cell(bounds.end, width, radius)
		for x in range(first.x, last.x + 1):
			for z in range(first.y, last.y + 1):
				var cell := Vector2i(x, z)
				if not bins.has(cell):
					bins[cell] = []
				bins[cell].append(entry)

	func _vfx_cell(pos: Vector3, width: float, padding: float) -> Vector2i:
		return Vector2i(floori((pos.x + padding) / width), floori((pos.z + padding) / width))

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
		if weather:
			var mat := ShaderMaterial.new()
			mat.shader = _vfx_shader("weather", WEATHER_SOURCE)
			node.material_override = mat
		else:
			_vfx_bucket_presets[key] = preset
			_bind_ambient(node, preset)
		root.add_child(node)
		_vfx_nodes[key] = node
		return node

	func _vfx_shader(variant: String, source: String) -> Shader:
		if not _vfx_shaders.has(variant):
			var shader := Shader.new()
			shader.code = source
			_vfx_shaders[variant] = shader
		return _vfx_shaders[variant]

	func _bind_ambient(node: MultiMeshInstance3D, preset: Dictionary) -> void:
		var additive: bool = preset.blend == "additive"
		var lit: bool = _tier.ambientLit and _ambient_lit(preset)
		var soft: bool = lit and _tier.ambientSoft
		var variant := "%s:%s:%s" % [preset.blend, soft, lit]
		var shader: Shader = _vfx_shaders.get(variant)
		if shader == null:
			var source := PARTICLE_UNLIT_SOURCE
			if lit:
				source = PARTICLE_SOURCE if soft else PARTICLE_LIT_SOURCE
			if additive:
				source = source.replace("blend_mix", "blend_add")
			shader = _vfx_shader(variant, source)
		var previous := node.material_override as ShaderMaterial
		if previous != null:
			if previous.shader == shader:
				return
			_receivers.erase(previous)
		var mat := ShaderMaterial.new()
		mat.shader = shader
		_set_particle_param(mat, "emitters", _vfx_texture)
		_set_particle_param(mat, "sprite", PARTICLE_SPRITES.find(preset.sprite))
		_set_particle_param(mat, "additive", additive)
		_set_particle_param(mat, "near_fade", Vector2(PARTICLE_NEAR[0], PARTICLE_NEAR[1]))
		_set_particle_param(mat, "curl_frequency", PARTICLE_CURL)
		if lit:
			_track_point_receiver(mat)
		node.material_override = mat

	func _sync_ambient_quality() -> void:
		_vfx_bins = {}
		_vfx_streams.clear()
		for entry in _vfx_entries:
			_index_bounds(entry, entry.bounds)
		for key in _vfx_bucket_presets:
			_bind_ambient(_vfx_nodes[key], _vfx_bucket_presets[key])
		if not _vfx_stats.is_empty():
			update_ambient(0.0, _vfx_camera)

	func _prepare_bucket(node: MultiMeshInstance3D, count: int, eye: Vector3) -> void:
		var mesh := node.multimesh
		var mat := node.material_override as ShaderMaterial
		var weather: bool = mat.shader == _vfx_shaders.get("weather")
		if mesh.instance_count < count:
			mesh.instance_count = mini(_tier.ambientParticlesMax, nearest_po2(count))
			if weather:
				for i in range(mesh.instance_count):
					mesh.set_instance_transform(i, Transform3D.IDENTITY)
		mesh.visible_instance_count = count
		var radius := float(_tier.ambientDistanceM)
		node.custom_aabb = AABB(eye - Vector3.ONE * radius, Vector3.ONE * radius * 2.0)
		if weather:
			_set_particle_param(mat, "clock_s", _weather_time)
		else:
			_set_particle_param(mat, "clock_s", _vfx_time)
			_set_particle_param(mat, "wind", _weather_wind)
			_set_particle_param(mat, "ambient_eye", eye)
			_set_particle_param(mat, "ambient_range", Vector2(radius * PARTICLE_FADE, radius))
		node.visible = true

	# Packing establishes global point-first, then source order. Merge only
	# the local streams in that order, before grouping by sprite and blend.
	func _ambient_streams(eye: Vector3) -> void:
		for stream in _vfx_streams:
			var cell := _vfx_cell(eye, stream.width, 0.0)
			var bins: Dictionary = _vfx_bins[stream.width]
			stream.entries = bins.get(cell, NO_ROWS)
			stream.cursor = 0

	func _next_ambient() -> Dictionary:
		var best := -1
		var first := INF
		for i in range(_vfx_streams.size()):
			var stream: Dictionary = _vfx_streams[i]
			if stream.cursor >= stream.entries.size():
				continue
			var candidate: Dictionary = stream.entries[stream.cursor]
			if candidate.row < first:
				first = float(candidate.row)
				best = i
		if best < 0:
			return NO_EMITTER
		var selected: Dictionary = _vfx_streams[best]
		var entry: Dictionary = selected.entries[selected.cursor]
		selected.cursor += 1
		return entry

	func _ambient_demand(eye: Vector3, stage: int, remaining: int, draws: int) -> Dictionary:
		var groups := _vfx_active
		groups.clear()
		var budget := _vfx_budget
		budget.particles = remaining
		budget.draws = draws
		_ambient_streams(eye)
		while budget.particles > 0 and draws > 0:
			var entry := _next_ambient()
			if entry.is_empty():
				break
			var fade := _ambient_fade(entry, stage, eye)
			if fade <= 0.0:
				continue
			var new_bucket := not groups.has(entry.key)
			var demand := maxi(1, roundi(entry.count * fade))
			var count := ParticleBudget.allocate(budget, demand, new_bucket)
			if count == 0:
				continue
			var group: Dictionary = _vfx_groups[entry.key]
			if new_bucket:
				groups[entry.key] = group
				group.count = 0
				group.rows.clear()
			var row := Vector4(entry.row, count, fade, group.count)
			group.rows.append(row)
			group.count += count
		return groups

	func _ambient_fade(entry: Dictionary, stage: int, eye: Vector3) -> float:
		if (entry.mask & stage) == 0:
			return 0.0
		var effect: Dictionary = _vfx_presets[entry.preset]
		var weather: String = effect.get("condition", "")
		if not effect.has("initSpeedY"):
			weather = AshfoxWorldWire.AMBIENT_RULES[entry.preset].weather
		if weather != "" and active_weather != weather:
			return 0.0
		var box: AABB = entry.bounds
		var distance := eye.distance_to(eye.clamp(box.position, box.end))
		return 1.0 - smoothstep(_tier.ambientDistanceM * PARTICLE_FADE, _tier.ambientDistanceM, distance)

	# Rows store texture index, allocated length, fade and bucket offset.
	# Match by index so unchanged ranges survive earlier insertions/removals.
	func _upload_ambient(mesh: MultiMesh, group: Dictionary, old: Array) -> void:
		# MultiMesh packs three transform rows followed by RGBA custom data.
		var stride := 16
		var buffer: PackedFloat32Array = group.buffer
		if buffer.size() != mesh.instance_count * stride:
			buffer.resize(mesh.instance_count * stride)
			buffer.fill(0.0)
			for base in range(0, buffer.size(), stride):
				buffer[base] = 1.0
				buffer[base + 5] = 1.0
				buffer[base + 10] = 1.0
		var changed := false
		var previous := 0
		for row in group.rows:
			while previous < old.size() and old[previous].x < row.x:
				previous += 1
			var start := 0
			if previous < old.size():
				var prior: Vector4 = old[previous]
				if prior.x == row.x and prior.w == row.w:
					start = int(prior.y)
			if start >= int(row.y):
				continue
			changed = true
			for i in range(start, int(row.y)):
				var slot := (int(row.w) + i) * stride + 12
				buffer[slot] = row.x
				buffer[slot + 1] = i
		if changed:
			mesh.buffer = buffer

	func _draw_ambient(key: String, group: Dictionary, eye: Vector3) -> void:
		var node := _vfx_bucket(key, group.preset, false)
		var mesh := node.multimesh
		# Growing the MultiMesh invalidates all existing instance data.
		var old: Array = group.previous
		if mesh.instance_count < group.count:
			old.clear()
		_prepare_bucket(node, group.count, eye)
		_upload_ambient(mesh, group, old)
		group.previous = group.rows
		group.rows = old

	func update_ambient(dt: float, camera_pos: Vector3) -> void:
		if _disposed or not root.is_inside_tree() or not is_finite(dt):
			return
		_vfx_camera = camera_pos
		var eye := root.to_local(camera_pos)
		_vfx_time = fmod(_vfx_time + clampf(dt, 0, 1), AMBIENT_TUNING.particlePeriodS)
		_weather_time = fmod(_weather_time + clampf(dt, 0, 1), AMBIENT_TUNING.weatherPeriodS)
		for bucket in _vfx_nodes:
			_vfx_nodes[bucket].visible = false
		var plan := _draw_weather(eye)
		var stage := int(PARTICLE_STAGES.get(active_time_stage, PARTICLE_STAGES.all))
		var groups := _ambient_demand(eye, stage, plan[2], plan[3])
		var particles: int = plan[0] + plan[1]
		var draws := int(plan[0] > 0) + int(plan[1] > 0)
		for key in groups:
			_draw_ambient(key, groups[key], eye)
			particles += groups[key].count
			draws += 1
		_update_volume()
		_vfx_stats.particles = particles
		_vfx_stats.drawCalls = draws
		_vfx_stats.precipitation = plan[0]
		_vfx_stats.splashes = plan[1]

	func ambient_stats() -> Dictionary:
		var stats := _vfx_stats.duplicate()
		stats.volumeDispatches = _volume.dispatches() if _volume != null else 0
		return stats

	func _dispose_ambient() -> void:
		_detach_volume()
		_vfx_bins.clear()
		_vfx_presets = {}
		_weather_effects.clear()
		_vfx_groups.clear()
		_vfx_active.clear()
		_vfx_streams.clear()
		_vfx_entries.clear()
		_vfx_bucket_presets.clear()
		_vfx_nodes.clear()
		_vfx_shaders.clear()
		_vfx_texture = null
		_columns = null
		_column_pixels = null
		_column_heights.clear()
		_column_changes.clear()
		_column_regions.clear()
		_column_extremes.clear()
		_vfx_stats.clear()
