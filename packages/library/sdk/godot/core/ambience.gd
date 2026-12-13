class AmbienceGrid:
	var cells := {}
	var large := []

	static func cell(p: Vector3) -> Vector2i:
		return Vector2i(floori(p.x / 32.0), floori(p.z / 32.0))

	func insert(lo: Vector3, hi: Vector3, item, radius: float = 0.0) -> void:
		var first := cell(lo - Vector3.ONE * radius)
		var last := cell(hi + Vector3.ONE * radius)
		# World-wide beds need one entry, not a copy in every cell.
		if (last.x - first.x + 1) * (last.y - first.y + 1) > 1024:
			large.append(item)
			return
		for x in range(first.x, last.x + 1):
			for z in range(first.y, last.y + 1):
				var key := Vector2i(x, z)
				if not cells.has(key):
					cells[key] = []
				cells[key].append(item)

	func at(p: Vector3) -> Array:
		return cells.get(cell(p), []) + large

class AmbienceMix:
	var rooms := AmbienceGrid.new()
	var sources := AmbienceGrid.new()
	var wire: Dictionary
	var wind := {}
	var max_wind := 1.0

	static func vector(p: Array) -> Vector3:
		return Vector3(p[0], p[1], p[2])

	static func bounds(source: Dictionary) -> Array:
		if source.has("min"):
			return [vector(source.min), vector(source.max)]
		if source.has("position"):
			return [vector(source.position), vector(source.position)]
		var lo := vector(source.points[0])
		var hi := lo
		for p in source.points:
			lo = lo.min(vector(p))
			hi = hi.max(vector(p))
		return [lo, hi]

	func _init(section: Dictionary, weather: Array) -> void:
		wire = section
		for w in weather:
			wind[w.preset] = w.get("windSpeed", 0.0)
			max_wind = maxf(max_wind, wind[w.preset])
		for i in range(wire.enclosures.size()):
			var room: Dictionary = wire.enclosures[i]
			rooms.insert(vector(room.min), vector(room.max), i)
		var serial := 0
		var beds := {}
		for source in wire.emitters + wire.beds:
			var box := bounds(source)
			var layers: Array = wire.presets[source.preset].layers
			for i in range(layers.size()):
				var layer: Dictionary = layers[i]
				var bed: bool = not source.has("shape")
				var id := "%s:%d" % [source.preset, i]
				if not bed or not beds.has(id):
					if bed:
						beds[id] = serial
					serial += 1
				var key: int = beds[id] if bed else serial - 1
				var track := {"source": source, "layer": layer, "key": key, "bed": bed}
				sources.insert(box[0], box[1], track, 0.0 if bed else layer.outerRadius)

	static func position(source: Dictionary, p: Vector3) -> Vector3:
		match source.get("shape", ""):
			"point":
				return vector(source.position)
			"box":
				return p.clamp(vector(source.min), vector(source.max))
			"polyline":
				return vector(AmbienceMath.project([p.x, p.y, p.z], source.points).closest)
		return p

	static func contains(box: Dictionary, p: Vector3) -> bool:
		if p != p.clamp(vector(box.min), vector(box.max)):
			return false
		for plane in box.get("clipPlanes", []):
			if plane[0] * p.x + plane[1] * p.y + plane[2] * p.z > plane[3] + 1e-8:
				return false
		return true

	func room_at(p: Vector3) -> int:
		var found := -1
		for i in rooms.at(p):
			if (found < 0 or i < found) and contains(wire.enclosures[i], p):
				found = i
		return found

	func occlusion(room: int, bus: int) -> Dictionary:
		if bus == -2:
			return AmbienceMath.outdoor(null if room < 0 else wire.enclosures[room].openness)
		return AmbienceMath.boundary(room, bus, wire.enclosures)

	func _score(track: Dictionary, frame: Dictionary, choices: Dictionary) -> void:
		var s: Dictionary = track.source
		var layer: Dictionary = track.layer
		if (int(s.stageMask) & int(layer.stageMask) & int(frame.mask)) == 0:
			return
		var enclosure := int(s.get("enclosure", -1))
		var bus := -2 if track.bed else enclosure
		var wet: float = frame.rain if s.preset == "rain_bed" else 1.0
		var weather: float = frame.rain * layer.rainCoupling + frame.wind * layer.windCoupling
		var d := position(s, frame.p).distance_to(frame.p)
		var gain: float = s.gainScale * layer.gain * wet * (1.0 + weather) * AmbienceMath.distance_gain(d, layer.innerRadius, layer.outerRadius)
		var priority := AmbienceMath.priority({
			"effectiveGain": gain * occlusion(frame.room, bus).gain, "distanceM": d,
			"outerRadiusM": layer.outerRadius, "sameEnclosure": enclosure == frame.room,
			"weatherCoupled": weather > 0, "isBed": track.bed
		})
		if priority > choices.get(track.key, {}).get("priority", 0.0):
			choices[track.key] = {"key": track.key, "track": track, "priority": priority, "gain": gain, "bus": bus}

	func rank(p: Vector3, room: int, stage: String, rain: float, weather: String) -> Array:
		var mask := 1 << maxi(0, AshfoxWorldWire.TIME_STAGES.find(stage))
		var frame := {"p": p, "room": room, "mask": mask, "rain": rain, "wind": wind.get(weather, 0.0) / max_wind}
		var choices := {}
		for track in sources.at(p):
			if not track.bed or contains(track.source, p):
				_score(track, frame, choices)
		if room >= 0:
			var box: Dictionary = wire.enclosures[room]
			for probe in [Vector3(box.min[0] - 0.001, p.y, p.z), Vector3(box.max[0] + 0.001, p.y, p.z), Vector3(p.x, p.y, box.min[2] - 0.001), Vector3(p.x, p.y, box.max[2] + 0.001)]:
				for track in sources.at(probe):
					if track.bed and contains(track.source, probe):
						_score(track, frame, choices)
		return choices.values()
