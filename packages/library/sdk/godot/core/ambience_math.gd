class AmbienceMath:
	static func distance_gain(d: float, inner: float, outer: float) -> float:
		if d <= inner:
			return 1.0
		if d >= outer:
			return 0.0
		var t: float = (d - inner) / (outer - inner)
		return pow(1.0 - t * t * (3.0 - 2.0 * t), WORLD_AMBIENCE_TUNING.distanceRolloffPower)

	# Group consecutive segments to amortize tree storage. Preserve double precision wire coordinates.
	const SEGMENTS_PER_LEAF := 16

	static func segments(points: Array) -> Dictionary:
		var leaves: Array = []
		var start: int = 0
		while start < points.size() - 1:
			var end: int = mini(points.size() - 1, start + SEGMENTS_PER_LEAF)
			var low: Array = points[start].slice(0)
			var high: Array = low.slice(0)
			for i in range(start + 1, end + 1):
				for axis in range(3):
					low[axis] = minf(low[axis], points[i][axis])
					high[axis] = maxf(high[axis], points[i][axis])
			var leaf: Dictionary = {"min": low, "max": high, "start": start, "end": end}
			leaves.append(leaf)
			start = end
		return AshfoxAmbienceWire.bounds_tree(leaves, range(leaves.size()))

	static func _lower_bound(p: Array, node: Dictionary) -> float:
		var total: float = 0.0
		for axis in range(3):
			var delta: float = p[axis] - clampf(p[axis], node.min[axis], node.max[axis])
			total += delta * delta
		return total

	static func _segment(p: Array, a: Array, b: Array, i: int, hit: Dictionary) -> void:
		var x: float = b[0] - a[0]
		var y: float = b[1] - a[1]
		var z: float = b[2] - a[2]
		var length_sq: float = x * x + y * y + z * z
		var t: float = 0.0
		if length_sq > 1e-12:
			var dot: float = (p[0] - a[0]) * x + (p[1] - a[1]) * y + (p[2] - a[2]) * z
			t = clampf(dot / length_sq, 0.0, 1.0)
		var cx: float = a[0] + x * t
		var cy: float = a[1] + y * t
		var cz: float = a[2] + z * t
		var dx: float = p[0] - cx
		var dy: float = p[1] - cy
		var dz: float = p[2] - cz
		var d: float = dx * dx + dy * dy + dz * dz
		if d < hit.distance or (d == hit.distance and i < hit.segmentIndex):
			hit.closest[0] = cx
			hit.closest[1] = cy
			hit.closest[2] = cz
			hit.distance = d
			hit.segmentIndex = i
			hit.t = t

	static func _nearest(p: Array, points: Array, node: Dictionary, hit: Dictionary) -> void:
		if not node.has("left"):
			for i in range(node.start, node.end):
				_segment(p, points[i], points[i + 1], i, hit)
			return
		var left: float = _lower_bound(p, node.left)
		var right: float = _lower_bound(p, node.right)
		var near_node: Dictionary = node.left if left <= right else node.right
		var far_node: Dictionary = node.right if left <= right else node.left
		if minf(left, right) <= hit.distance:
			_nearest(p, points, near_node, hit)
		if maxf(left, right) <= hit.distance:
			_nearest(p, points, far_node, hit)

	static func project(p: Array, points: Array, tree: Dictionary) -> Dictionary:
		var hit: Dictionary = {"closest": [0.0, 0.0, 0.0], "distance": INF, "segmentIndex": 0, "t": 0.0}
		if points.size() == 1:
			_segment(p, points[0], points[0], 0, hit)
		elif not tree.is_empty():
			_nearest(p, points, tree, hit)
		hit.distance = sqrt(hit.distance)
		return hit

	static func attenuation(amount: float, db: float, cutoff: float) -> Dictionary:
		var full: float = WORLD_AMBIENCE_TUNING.unoccludedLpfHz
		var gain_db: float = db * clampf(amount, 0, 1)
		return {"gainDb": gain_db, "gain": pow(10.0, gain_db / 20.0), "lowPassHz": full * pow(cutoff / full, clampf(amount, 0, 1))}

	static func outdoor(openness: Variant) -> Dictionary:
		var amount: float = 0.0 if openness == null else 1.0 - float(openness)
		return attenuation(amount, WORLD_AMBIENCE_TUNING.indoorOutdoorBedAttenDb, WORLD_AMBIENCE_TUNING.indoorOutdoorBedLpfHz)

	static func acoustic_room(room: Dictionary) -> Dictionary:
		var adjacent: Dictionary = {}
		for index in room.adjacent:
			var neighbour: int = int(index)
			adjacent[neighbour] = true
		return {"openness": room.openness, "adjacent": adjacent}

	static func rain_gate(source: Dictionary, rain: float) -> float:
		return rain if source.get("region") == AMBIENCE_RAIN_REGION else 1.0

	static func boundary(listener: int, emitter: int, rooms: Array) -> Dictionary:
		if listener == emitter:
			return outdoor(null)
		var amount: float = 0.0
		if listener < 0 or emitter < 0:
			amount = 1.0 - rooms[maxi(listener, emitter)].openness
		else:
			var a: Dictionary = rooms[listener]
			var b: Dictionary = rooms[emitter]
			var adjacent: Dictionary = a.adjacent
			var reverse: Dictionary = b.adjacent
			if not adjacent.has(emitter) and not reverse.has(listener):
				return attenuation(1.0 - 0.5 * minf(a.openness, b.openness), WORLD_AMBIENCE_TUNING.indirectEnclosureAttenDb, WORLD_AMBIENCE_TUNING.indirectEnclosureLpfHz)
			amount = 1.0 - 0.5 * (a.openness + b.openness)
		return attenuation(amount, WORLD_AMBIENCE_TUNING.crossEnclosureAttenDb, WORLD_AMBIENCE_TUNING.crossEnclosureLpfHz)

	static func alpha(dt: float, seconds: float) -> float:
		if dt <= 0:
			return 0.0
		return 1.0 if seconds <= 0 else 1.0 - exp(-dt / seconds)

	static func priority(input: Dictionary) -> float:
		if input.effectiveGain <= WORLD_AMBIENCE_TUNING.audibleGainFloor:
			return 0.0
		var proximity: float = 1.0
		if input.outerRadiusM > 0:
			proximity = clampf(1.0 - input.distanceM / input.outerRadiusM, 0, 1)
		var room: float = WORLD_AMBIENCE_TUNING.enclosurePriorityBonus if input.sameEnclosure else 0.0
		var weather: float = WORLD_AMBIENCE_TUNING.weatherPriorityBonus if input.weatherCoupled else 0.0
		var bed: float = -0.05 if input.isBed else 0.0
		return maxf(0, input.effectiveGain * (0.65 + 0.35 * proximity) + room + weather + bed)

	static func before(a: Dictionary, b: Dictionary) -> bool:
		return a.priority > b.priority or (a.priority == b.priority and a.key < b.key)

	# Bed cuts and doorway probes can compete for the same preset/layer key.
	static func offer(choices: Array, choice: Dictionary, limit: int) -> void:
		if limit <= 0 or (choices.size() == limit and not before(choice, choices[limit - 1])):
			return
		if choice.entry.bed:
			for i in range(choices.size()):
				if choices[i].key != choice.key:
					continue
				if not before(choice, choices[i]):
					return
				choices.remove_at(i)
				break
		if choices.size() == limit:
			choices.pop_back()
		choices.insert(choices.bsearch_custom(choice, before), choice)
