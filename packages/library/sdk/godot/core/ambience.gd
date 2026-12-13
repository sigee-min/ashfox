class AmbienceGrid:
	var cells: Dictionary = {}
	var large: Array = []

	static func cell(p: Vector3) -> Vector2i:
		return Vector2i(floori(p.x / 32.0), floori(p.z / 32.0))

	func insert(lo: Vector3, hi: Vector3, item: Variant, radius: float = 0.0) -> void:
		var first: Vector2i = cell(lo - Vector3.ONE * radius)
		var last: Vector2i = cell(hi + Vector3.ONE * radius)
		# World-wide beds need one entry, not a copy in every cell.
		if (last.x - first.x + 1) * (last.y - first.y + 1) > 1024:
			large.append(item)
			return
		for x in range(first.x, last.x + 1):
			for z in range(first.y, last.y + 1):
				var key: Vector2i = Vector2i(x, z)
				if not cells.has(key):
					cells[key] = []
				cells[key].append(item)

	func at(p: Vector3) -> Array:
		return cells.get(cell(p), []) + large

class AmbienceMix:
	var rooms: AmbienceGrid = AmbienceGrid.new()
	var sources: AmbienceGrid = AmbienceGrid.new()
	var acoustics: Array = []
	var wire: Dictionary
	var wind: Dictionary = {}
	var max_wind: float = 1.0

	static func vector(p: Array) -> Vector3:
		return Vector3(p[0], p[1], p[2])

	static func bounds(source: Dictionary) -> Array:
		if source.has("min"):
			return [vector(source.min), vector(source.max)]
		if source.has("position"):
			return [vector(source.position), vector(source.position)]
		var lo: Vector3 = vector(source.points[0])
		var hi: Vector3 = lo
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
		var serial: int = 0
		var beds: Dictionary = {}
		for source in wire.emitters + wire.beds:
			var box: Array = bounds(source)
			var layers: Array = wire.presets[source.preset].layers
			for i in range(layers.size()):
				var layer: Dictionary = layers[i]
				var bed: bool = not source.has("shape")
				var id: String = "%s:%d" % [source.preset, i]
				if not bed or not beds.has(id):
					if bed:
						beds[id] = serial
					serial += 1
				var key: int = beds[id] if bed else serial - 1
				var track: Dictionary = {"source": source, "layer": layer, "key": key, "bed": bed}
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
		var found: int = -1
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
		var enclosure: int = int(s.get("enclosure", -1))
		var bus: int = -2 if track.bed else enclosure
		var wet: float = AmbienceMath.rain_gate(s, frame.rain)
		var weather: float = frame.rain * layer.rainCoupling + frame.wind * layer.windCoupling
		var d: float = position(s, frame.p).distance_to(frame.p)
		var gain: float = s.gainScale * layer.gain * wet * (1.0 + weather) * AmbienceMath.distance_gain(d, layer.innerRadius, layer.outerRadius)
		var priority: float = AmbienceMath.priority({
			"effectiveGain": gain * occlusion(frame.room, bus).gain, "distanceM": d,
			"outerRadiusM": layer.outerRadius, "sameEnclosure": enclosure == frame.room,
			"weatherCoupled": weather > 0, "isBed": track.bed
		})
		if priority > choices.get(track.key, {}).get("priority", 0.0):
			choices[track.key] = {"key": track.key, "track": track, "priority": priority, "gain": gain, "bus": bus}

	func rank(p: Vector3, room: int, stage: String, rain: float, weather: String) -> Array:
		var mask: int = 1 << maxi(0, AshfoxWorldWire.TIME_STAGES.find(stage))
		var frame: Dictionary = {"p": p, "room": room, "mask": mask, "rain": rain, "wind": wind.get(weather, 0.0) / max_wind}
		var choices: Dictionary = {}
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
	var voices: Dictionary = {}
	var free_players: Array[AudioStreamPlayer3D] = []
	var reverbs: Dictionary = {}
	var filters: Dictionary = {}
	var next_shot: Dictionary = {}
	var pending: Dictionary = {}
	var clock: float = 0.0
	var next_rank: float = 0.0
	var deadline: float = 0.0
	var limit: int
	var host: AshfoxRuntime
	var parent: Node3D
	var fade: float = WORLD_AMBIENCE_TUNING.crossfadeSeconds

	func _init(runtime: AshfoxRuntime, world: AshfoxWorldHandle, tier: Dictionary) -> void:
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

	func _room_send(id: int) -> String:
		if id < 0:
			return "Master"
		var space: String = mix.wire.enclosures[id].space
		var ir: String = mix.wire.get("reverb", {}).get(space, "")
		if ir.is_empty() or not host._audio_streams.has(ir):
			return "Master"
		if not reverbs.has(space):
			reverbs[space] = _reverb_bus(space, host._audio_streams[ir])
		return reverbs[space]

	func _route(id: int, room: int) -> String:
		if not filters.has(id):
			var low: AudioEffectLowPassFilter = AudioEffectLowPassFilter.new()
			var send: String = _room_send(id)
			var bus: String = _bus(str(id), low, send)
			var occ: Dictionary = mix.occlusion(room, id)
			low.cutoff_hz = occ.lowPassHz
			_set_gain(bus, occ.gainDb)
			filters[id] = {"name": bus, "low": low, "send": send, "gain": occ.gain}
		return filters[id].name

	func _transition(room: int, dt: float) -> void:
		var alpha: float = AmbienceMath.alpha(dt, fade)
		for id in filters:
			var occ: Dictionary = mix.occlusion(room, id)
			var entry: Dictionary = filters[id]
			entry.low.cutoff_hz = lerpf(entry.low.cutoff_hz, occ.lowPassHz, alpha)
			entry.gain = lerpf(entry.gain, occ.gain, alpha)
			_set_gain(entry.name, linear_to_db(entry.gain))

	func _release(key: int) -> void:
		var player: AudioStreamPlayer3D = voices[key].player
		player.stop()
		player.stream = null
		player.bus = "Master"
		free_players.append(player)
		voices.erase(key)

	func _start(choice: Dictionary, room: int, point: Vector3) -> void:
		var player: AudioStreamPlayer3D = _new_player() if free_players.is_empty() else free_players.pop_back()
		var layer: Dictionary = choice.track.layer
		player.volume_db = -120.0
		player.global_position = mix.position(choice.track.source, point)
		player.bus = _route(choice.bus, room)
		var one_shot: bool = layer.has("intervalS")
		if not host.configure_audio_player(layer.sound, player, one_shot):
			free_players.append(player)
			return
		voices[choice.key] = {"player": player, "choice": choice, "gain": 0.0, "target": choice.gain, "end": deadline}
		if one_shot:
			next_shot[choice.key] = clock + player.stream.get_length() + randf_range(layer.intervalS[0], layer.intervalS[1])

	func _prune() -> void:
		var used: Dictionary = {}
		var sends: Dictionary = {}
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

	func _select(world: AshfoxWorldHandle, point: Vector3, room: int) -> void:
		var ranked: Array = mix.rank(point, room, world.active_time_stage, world._wet_rain_intensity, world.active_weather)
		var eligible: Array = []
		for choice in ranked:
			if not host._audio_streams.has(choice.track.layer.sound):
				continue
			if voices.has(choice.key) or next_shot.get(choice.key, 0.0) <= clock:
				eligible.append(choice)
		pending.clear()
		deadline = clock + fade
		var selected: Dictionary = {}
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
		var swaps: int = maxi(0, voices.size() + pending.size() - limit)
		var index: int = 0
		for key in voices:
			if selected.has(key):
				continue
			index += 1
			var voice: Dictionary = voices[key]
			var end: float = clock + fade * index / (2.0 * swaps) if index <= swaps else deadline
			voice.end = minf(voice.end, end) if voice.target == 0 else end
			voice.target = 0.0

	func update(world: AshfoxWorldHandle, point: Vector3, dt: float) -> void:
		clock += dt
		var room: int = mix.room_at(point)
		var changed: bool = false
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
