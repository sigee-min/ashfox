class AmbienceMath:
	static func distance_gain(d: float, inner: float, outer: float) -> float:
		if d <= inner:
			return 1.0
		if d >= outer:
			return 0.0
		var t: float = (d - inner) / (outer - inner)
		return pow(1.0 - t * t * (3.0 - 2.0 * t), WORLD_AMBIENCE_TUNING.distanceRolloffPower)

	static func project(p: Array, points: Array) -> Dictionary:
		var best: float = INF
		var hit: Dictionary = {"closest": [0, 0, 0], "distance": INF, "segmentIndex": 0, "t": 0.0}
		if points.is_empty():
			return hit
		for i in range(maxi(1, points.size() - 1)):
			var a: Array = points[i]
			var b: Array = points[mini(i + 1, points.size() - 1)]
			var ab: Array = [b[0] - a[0], b[1] - a[1], b[2] - a[2]]
			var length_sq: float = ab[0] * ab[0] + ab[1] * ab[1] + ab[2] * ab[2]
			var t: float = 0.0
			if length_sq > 1e-12:
				var dot: float = (p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1] + (p[2] - a[2]) * ab[2]
				t = clampf(dot / length_sq, 0.0, 1.0)
			var q: Array = [a[0] + ab[0] * t, a[1] + ab[1] * t, a[2] + ab[2] * t]
			var d: float = 0.0
			for axis in range(3):
				d = d + (p[axis] - q[axis]) * (p[axis] - q[axis])
			if d < best:
				best = d
				hit = {"closest": q, "distance": sqrt(d), "segmentIndex": i, "t": t}
		return hit

	static func attenuation(amount: float, db: float, cutoff: float) -> Dictionary:
		var full: float = WORLD_AMBIENCE_TUNING.unoccludedLpfHz
		var gain_db: float = db * clampf(amount, 0, 1)
		return {"gainDb": gain_db, "gain": pow(10.0, gain_db / 20.0), "lowPassHz": full * pow(cutoff / full, clampf(amount, 0, 1))}

	static func outdoor(openness: Variant) -> Dictionary:
		var amount: float = 0.0 if openness == null else 1.0 - float(openness)
		return attenuation(amount, WORLD_AMBIENCE_TUNING.indoorOutdoorBedAttenDb, WORLD_AMBIENCE_TUNING.indoorOutdoorBedLpfHz)

	static func acoustic_room(room: Dictionary) -> Dictionary:
		var adjacent: Array = []
		for index in room.adjacent:
			var neighbour: int = int(index)
			adjacent.append(neighbour)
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
			var adjacent: Array = a.adjacent
			var reverse: Array = b.adjacent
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

	static func winners(choices: Array, limit: int) -> Array:
		choices.sort_custom(before)
		if choices.size() > limit:
			choices.resize(limit)
		return choices
