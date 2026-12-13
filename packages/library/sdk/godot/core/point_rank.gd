	static func _mount_key(data: Dictionary) -> String:
		var id: String = data.id
		var placement := id.left(id.rfind("/"))
		var scale: float = WORLD_POINT_LIGHT.mountPrecision
		var p: Array = data.position
		return "%s:%d,%d,%d" % [placement, floorf(p[0] * scale + 0.5), floorf(p[1] * scale + 0.5), floorf(p[2] * scale + 0.5)]

	static func _powered(data: Dictionary) -> bool:
		if not AshfoxWorldWire._vec3(data.get("position")):
			return false
		for field in ["radius", "intensity"]:
			if not AshfoxWorldWire._is_num(data.get(field)) or data[field] <= 0:
				return false
		return AshfoxWorldWire._is_num(data.get("flicker", 0))

	static func _index_point_sources(state: Dictionary, bins: Dictionary) -> String:
		var bin_metres: float = float(WORLD_POINT_LIGHT.binMetres)
		var mounted := {}
		var id := 0
		for field in ["nightLights", "interiorLights", "subterraneanLights"]:
			var outdoor: bool = field == "nightLights"
			var scale: float = WORLD_POINT_LIGHT.outdoorRadius if outdoor else WORLD_POINT_LIGHT.interiorRadius
			for data in state.get(field, []):
				var fixture = data.get("fixture")
				if not FIXTURE_WEIGHTS.has(fixture):
					return "Unknown fixture in worldState.%s: %s" % [field, fixture]
				var box = data.get("enclosure")
				if data.has("enclosure") and not _valid_enclosure(box):
					return "Invalid enclosure in worldState.%s" % field
				if not _powered(data) or _duplicate_mount(data, mounted):
					continue
				var p: Array = data.position
				var cell: Vector2i = Vector2i(floori(p[0] / bin_metres), floori(p[2] / bin_metres))
				if not bins.has(cell):
					bins[cell] = []
				var entry := {"id": id, "position": Vector3(p[0], p[1], p[2]), "data": data, "outdoor": outdoor}
				entry.box = box
				entry.weight = FIXTURE_WEIGHTS[fixture]
				entry.reach = scale * data.radius
				var shadow: Variant = data.get("shadow", WORLD_POINT_LIGHT.shadow)
				entry.shadow = typeof(shadow) == TYPE_BOOL and shadow == true
				bins[cell].append(entry)
				id += 1
		return ""

	static func _valid_enclosure(box) -> bool:
		return typeof(box) == TYPE_DICTIONARY and AshfoxWorldWire._vec3(box.get("min")) and AshfoxWorldWire._vec3(box.get("max"))

	static func _duplicate_mount(data: Dictionary, mounted: Dictionary) -> bool:
		if data.get("sourceKind") != "building":
			return false
		var key := _mount_key(data)
		if mounted.has(key):
			return true
		mounted[key] = true
		return false

	static func _inside(box, focus: Vector3) -> bool:
		if box == null:
			return false
		for axis in range(3):
			if focus[axis] < box.min[axis] or focus[axis] > box.max[axis]:
				return false
		return true

	static func _view_weight(entry: Dictionary, focus: Vector3, forward: Vector3) -> float:
		var policy := WORLD_POINT_LIGHT
		var horizontal := sqrt(forward.x * forward.x + forward.z * forward.z)
		if entry.distance <= entry.reach or horizontal < policy.minForward:
			return 1.0
		var p: Array = entry.data.position
		var facing: float = ((p[0] - focus.x) * forward.x + (p[2] - focus.z) * forward.z) / (horizontal * entry.distance)
		return policy.offViewWeight + (1.0 - policy.offViewWeight) * smoothstep(policy.viewStart, policy.viewEnd, facing)

	static func _before(a: Dictionary, b: Dictionary, local: bool) -> bool:
		if local and a.distance != b.distance:
			return a.distance < b.distance
		if a.score != b.score:
			return a.score < b.score
		if a.distance != b.distance:
			return a.distance < b.distance
		return a.order < b.order

	static func _insert_rank(items: Array, entry: Dictionary, limit: int, local: bool) -> void:
		var i := items.size()
		while i > 0 and _before(entry, items[i - 1], local):
			i -= 1
		if i >= limit:
			return
		if items.size() == limit:
			items.pop_back()
		items.insert(i, entry)

	func _nearby(focus: Vector3, forward: Vector3, level: float, count: int) -> Array:
		if count <= 0 or not focus.is_finite():
			return []
		var policy := WORLD_POINT_LIGHT
		var min_x := floori((focus.x - policy.activeRange) / policy.binMetres)
		var min_z := floori((focus.z - policy.activeRange) / policy.binMetres)
		var span := ceili(2.0 * policy.activeRange / policy.binMetres) + 1
		var reserve := maxi(1, floori(count / float(policy.reserveShare)))
		var ranked := []
		var reserved := []
		var order := 0
		for x in range(span):
			for z in range(span):
				var cell := Vector2i(min_x + x, min_z + z)
				if not _bins.has(cell):
					continue
				order = _rank_bin(_bins[cell], focus, forward, level, count, reserve, ranked, reserved, order)
		return _merge_ranks(ranked, reserved, count)

	static func _rank_bin(entries: Array, focus: Vector3, forward: Vector3, level: float, count: int, reserve: int, ranked: Array, reserved: Array, order: int) -> int:
		for entry in entries:
			if entry.outdoor and level <= 0:
				continue
			var p: Array = entry.data.position
			var dx: float = focus.x - p[0]
			var dy: float = focus.y - p[1]
			var dz: float = focus.z - p[2]
			entry.distance = sqrt(dx * dx + dy * dy + dz * dz)
			if entry.distance >= WORLD_POINT_LIGHT.activeRange:
				continue
			entry.score = entry.distance / (entry.weight * _view_weight(entry, focus, forward))
			entry.order = order
			order += 1
			_insert_rank(ranked, entry, count, false)
			if not entry.outdoor and entry.distance <= entry.reach and _inside(entry.box, focus):
				_insert_rank(reserved, entry, reserve, true)
		return order

	static func _merge_ranks(ranked: Array, reserved: Array, count: int) -> Array:
		if reserved.is_empty():
			return ranked
		var selected := []
		for entry in reserved:
			_insert_rank(selected, entry, count, false)
		for entry in ranked:
			if selected.size() == count:
				break
			if not reserved.has(entry):
				_insert_rank(selected, entry, count, false)
		return selected

	func _outdoor_gain() -> float:
		var t := WORLD_ATMO_TUNING
		match active_time_stage:
			"night":
				var urban: bool = manifest.worldState.get("urbanStageLighting", false)
				return t.outdoorLightGain * (t.outdoorUrbanNightLevel if urban else t.outdoorNightLevel)
			"golden_hour":
				return t.outdoorLightGain * t.outdoorGoldenHourLevel
			"dawn":
				return t.outdoorLightGain * t.outdoorDawnLevel
		return 0.0
