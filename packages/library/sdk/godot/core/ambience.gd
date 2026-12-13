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
	var acoustics: Array = []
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
			acoustics.append(AmbienceMath.acoustic_room(room))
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
		return AmbienceMath.boundary(room, bus, acoustics)

	func _score(track: Dictionary, frame: Dictionary, choices: Dictionary) -> void:
		var s: Dictionary = track.source
		var layer: Dictionary = track.layer
		if (int(s.stageMask) & int(layer.stageMask) & int(frame.mask)) == 0:
			return
		var enclosure := int(s.get("enclosure", -1))
		var bus := -2 if track.bed else enclosure
		var wet: float = AmbienceMath.rain_gate(s, frame.rain)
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

class AmbiencePlayer:
	var mix: AmbienceMix
	var voices := {}
	var free_players: Array[AudioStreamPlayer3D] = []
	var reverbs := {}
	var filters := {}
	var next_shot := {}
	var pending := {}
	var clock := 0.0
	var next_rank := 0.0
	var deadline := 0.0
	var limit: int
	var host
	var parent: Node3D
	var fade: float = WORLD_AMBIENCE_TUNING.crossfadeSeconds

	func _init(runtime: Node, world, tier: Dictionary) -> void:
		host = runtime
		parent = world.root
		mix = AmbienceMix.new(world.manifest.ambience, world.manifest.get("worldState", {}).get("weatherPresets", []))
		set_budget(tier)
		for preset in mix.wire.presets.values():
			for layer in preset.layers:
				host._prepare_sound(layer.sound)
		for sound in mix.wire.get("reverb", {}).values():
			host._prepare_sound(sound)

	func set_budget(tier: Dictionary) -> void:
		limit = tier.ambientVoicesMax
		next_rank = 0.0
		pending.clear()
		while voices.size() > limit:
			_release(voices.keys().back())
		while free_players.size() + voices.size() > limit:
			free_players.pop_back().queue_free()
		_prune()

# @ashfox:spatial-player

	func _prune() -> void:
		var used := {}
		var sends := {}
		for voice in voices.values():
			used[voice.choice.bus] = true
		for id in filters.keys():
			if used.has(id):
				sends[filters[id].send] = true
				continue
			_remove_bus(filters[id].name)
			filters.erase(id)
		for space in reverbs.keys():
			if not sends.has(reverbs[space]):
				_remove_bus(reverbs[space])
				reverbs.erase(space)

	func _select(world, point: Vector3, room: int) -> void:
		var ranked := mix.rank(point, room, world.active_time_stage, world._wet_rain_intensity, world.active_weather)
		var eligible := []
		for choice in ranked:
			if not host._audio_streams.has(choice.track.layer.sound):
				continue
			if voices.has(choice.key) or next_shot.get(choice.key, 0.0) <= clock:
				eligible.append(choice)
		pending.clear()
		deadline = clock + fade
		var selected := {}
		for choice in AmbienceMath.winners(eligible, limit):
			selected[choice.key] = true
			if not voices.has(choice.key):
				pending[choice.key] = choice
				continue
			var voice: Dictionary = voices[choice.key]
			voice.choice = choice
			if voice.target != choice.gain:
				voice.target = choice.gain
				voice.end = deadline
		var swaps := maxi(0, voices.size() + pending.size() - limit)
		var index := 0
		for key in voices:
			if selected.has(key):
				continue
			index += 1
			var voice: Dictionary = voices[key]
			var end := clock + fade * index / (2.0 * swaps) if index <= swaps else deadline
			voice.end = minf(voice.end, end) if voice.target == 0 else end
			voice.target = 0.0

	func update(world, point: Vector3, dt: float) -> void:
		clock += dt
		var room := mix.room_at(point)
		var changed := false
		for key in voices.keys():
			var voice: Dictionary = voices[key]
			if not voice.player.playing or (voice.target == 0 and clock >= voice.end):
				_release(key)
				changed = true
				continue
			var blend: float = 1.0 if clock >= voice.end else dt / (voice.end - clock + dt)
			voice.gain = lerpf(voice.gain, voice.target, blend)
			voice.player.volume_db = linear_to_db(maxf(voice.gain, 1e-6))
			voice.player.global_position = mix.position(voice.choice.track.source, point)
		if clock >= next_rank:
			_select(world, point, room)
			next_rank = maxf(clock, next_rank) + 0.25
		if not pending.is_empty():
			for key in pending.keys():
				if voices.size() >= limit:
					break
				_start(pending[key], room, point)
				pending.erase(key)
				changed = true
		if changed:
			_prune()
		_transition(room, dt)

	func dispose() -> void:
		for key in voices.keys():
			_release(key)
		_prune()
		free_players.clear()
		pending.clear()
