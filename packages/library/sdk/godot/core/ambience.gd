class AmbienceMix:
	var rooms: Dictionary
	var emitters: Dictionary
	var beds: Dictionary
	var acoustics: Array = []
	var wire: Dictionary
	var wind: Dictionary = {}
	var max_wind: float = 1.0
	var listener_room: int = -1
	var attenuation: Dictionary = {}

	static func vector(p: Array) -> Vector3:
		return Vector3(p[0], p[1], p[2])

	static func _leaf(source: Dictionary, base: int, radius: float) -> Dictionary:
		var bed: bool = not source.has("shape")
		var tree: Dictionary = {}
		var box: Dictionary = source
		if source.has("points"):
			tree = AmbienceMath.segments(source.points)
			box = tree
		var low: Array = source.get("position", box.get("min"))
		var high: Array = source.get("position", box.get("max"))
		var lo: Vector3 = vector(low) - Vector3.ONE * radius
		var hi: Vector3 = vector(high) + Vector3.ONE * radius
		return {"min": [lo.x, lo.y, lo.z], "max": [hi.x, hi.y, hi.z], "source": source, "base": base, "bed": bed, "tree": tree}

	func _init(section: Dictionary, weather: Array) -> void:
		wire = section
		for w in weather:
			wind[w.preset] = w.get("windSpeed", 0.0)
			max_wind = maxf(max_wind, wind[w.preset])
		var boxes: Array = []
		for i in range(wire.enclosures.size()):
			var room: Dictionary = wire.enclosures[i]
			acoustics.append(AmbienceMath.acoustic_room(room))
			var entry: Dictionary = {"min": room.min, "max": room.max, "index": i}
			boxes.append(entry)
		rooms = AshfoxAmbienceWire.bounds_tree(boxes, range(boxes.size()))
		_index_sources()

	func _index_sources() -> void:
		# One leaf per geometry. Reserve contiguous layer keys without expanding shared presets.
		var radii: Dictionary = {}
		for preset in wire.presets:
			var radius: float = 0.0
			for layer in wire.presets[preset].layers:
				radius = maxf(radius, layer.outerRadius)
			radii[preset] = radius
		var serial: int = 0
		var geometries: Array = []
		for source in wire.emitters:
			var leaf: Dictionary = _leaf(source, serial, radii[source.preset])
			geometries.append(leaf)
			serial += wire.presets[source.preset].layers.size()
		var bases: Dictionary = {}
		var cuts: Array = []
		for source in wire.beds:
			if not bases.has(source.preset):
				bases[source.preset] = serial
				serial += wire.presets[source.preset].layers.size()
			var leaf: Dictionary = _leaf(source, bases[source.preset], 0.0)
			cuts.append(leaf)
		emitters = AshfoxAmbienceWire.bounds_tree(geometries, range(geometries.size()))
		beds = AshfoxAmbienceWire.bounds_tree(cuts, range(cuts.size()))

	static func position(entry: Dictionary, p: Vector3) -> Vector3:
		var source: Dictionary = entry.source
		match source.get("shape", ""):
			"point":
				return vector(source.position)
			"box":
				return p.clamp(vector(source.min), vector(source.max))
			"polyline":
				if not entry.has("listener") or entry.listener != p:
					entry.closest = vector(AmbienceMath.project([p.x, p.y, p.z], source.points, entry.tree).closest)
					entry.listener = p
				return entry.closest
		return p

	static func contains(box: Dictionary, p: Vector3) -> bool:
		if box.is_empty() or p != p.clamp(vector(box.min), vector(box.max)):
			return false
		if not box.has("clipPlanes"):
			return true
		for plane in box.clipPlanes:
			if plane[0] * p.x + plane[1] * p.y + plane[2] * p.z > plane[3] + 1e-8:
				return false
		return true

	static func _room(node: Dictionary, p: Vector3, found: int) -> int:
		if not contains(node, p):
			return found
		if node.has("left"):
			return _room(node.right, p, _room(node.left, p, found))
		return node.index if found < 0 else mini(found, node.index)

	func room_at(p: Vector3) -> int:
		return _room(rooms, p, -1)

	func occlusion(room: int, bus: int) -> Dictionary:
		if room != listener_room:
			listener_room = room
			attenuation = {}
		if not attenuation.has(bus):
			if bus == -2:
				var openness: Variant = null if room < 0 else wire.enclosures[room].openness
				attenuation[bus] = AmbienceMath.outdoor(openness)
			else:
				attenuation[bus] = AmbienceMath.boundary(room, bus, acoustics)
		return attenuation[bus]

	func _score(entry: Dictionary, frame: Dictionary, layer: Dictionary, key: int, d: float) -> void:
		var s: Dictionary = entry.source
		if (int(s.stageMask) & int(layer.stageMask) & int(frame.mask)) == 0 or d >= layer.outerRadius:
			return
		if not frame.eligible.call(key, layer.sound):
			return
		var enclosure: int = int(s.get("enclosure", -1))
		var bus: int = -2 if entry.bed else enclosure
		var wet: float = AmbienceMath.rain_gate(s, frame.rain)
		var weather: float = frame.rain * layer.rainCoupling + frame.wind * layer.windCoupling
		var gain: float = s.gainScale * layer.gain * wet * (1.0 + weather) * AmbienceMath.distance_gain(d, layer.innerRadius, layer.outerRadius)
		var priority: float = AmbienceMath.priority({
			"effectiveGain": gain * occlusion(frame.room, bus).gain, "distanceM": d,
			"outerRadiusM": layer.outerRadius, "sameEnclosure": enclosure == frame.room,
			"weatherCoupled": weather > 0, "isBed": entry.bed
		})
		if priority > 0.0:
			var choice: Dictionary = {"key": key, "entry": entry, "layer": layer, "priority": priority, "gain": gain, "bus": bus}
			AmbienceMath.offer(frame.choices, choice, frame.limit)

	func _visit(node: Dictionary, p: Vector3, frame: Dictionary) -> void:
		if not contains(node, p):
			return
		if node.has("left"):
			_visit(node.left, p, frame)
			_visit(node.right, p, frame)
			return
		if node.bed and not contains(node.source, p):
			return
		var d: float = position(node, frame.p).distance_to(frame.p)
		var layers: Array = wire.presets[node.source.preset].layers
		for i in range(layers.size()):
			_score(node, frame, layers[i], node.base + i, d)

	func rank(p: Vector3, room: int, stage: String, rain: float, weather: String, limit: int, eligible: Callable) -> Array:
		var mask: int = 1 << maxi(0, AshfoxWorldWire.TIME_STAGES.find(stage))
		var frame: Dictionary = {"p": p, "room": room, "mask": mask, "rain": rain, "wind": wind.get(weather, 0.0) / max_wind, "choices": [], "limit": limit, "eligible": eligible}
		_visit(emitters, p, frame)
		_visit(beds, p, frame)
		if room >= 0:
			var box: Dictionary = wire.enclosures[room]
			for probe in [Vector3(box.min[0] - 0.001, p.y, p.z), Vector3(box.max[0] + 0.001, p.y, p.z), Vector3(p.x, p.y, box.min[2] - 0.001), Vector3(p.x, p.y, box.max[2] + 0.001)]:
				_visit(beds, probe, frame)
		return frame.choices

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
		refresh_sounds()

	func refresh_sounds() -> void:
		_reset_voices()
		next_rank = 0.0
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
		var impulse: AudioStream = null if ir.is_empty() else host._audio_stream(ir)
		if impulse == null:
			return "Master"
		if not reverbs.has(space):
			reverbs[space] = _reverb_bus(space, impulse)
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

	static func _volume_db(gain: float) -> float:
		return linear_to_db(maxf(gain, 1e-6))

	func _start(choice: Dictionary, room: int, point: Vector3) -> void:
		var player: AudioStreamPlayer3D = _new_player() if free_players.is_empty() else free_players.pop_back()
		var layer: Dictionary = choice.layer
		var one_shot: bool = layer.has("intervalS")
		var gain: float = choice.gain if one_shot else 0.0
		player.volume_db = _volume_db(gain)
		player.global_position = mix.position(choice.entry, point)
		player.bus = _route(choice.bus, room)
		if not host.configure_audio_player(layer.sound, player, one_shot):
			free_players.append(player)
			return
		voices[choice.key] = {"player": player, "choice": choice, "gain": gain, "target": choice.gain, "end": deadline}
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

	func _eligible(key: int, sound: String) -> bool:
		return host._audio_stream(sound) != null and (voices.has(key) or next_shot.get(key, 0.0) <= clock)

	func _select(world: AshfoxWorldHandle, point: Vector3, room: int) -> void:
		var ranked: Array = mix.rank(point, room, world.active_time_stage, world._wet_rain_intensity, world.active_weather, limit, _eligible)
		pending.clear()
		deadline = clock + fade
		var selected: Dictionary = {}
		for choice in ranked:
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
			voice.player.volume_db = _volume_db(voice.gain)
			voice.player.global_position = mix.position(voice.choice.entry, point)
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

	func _reset_voices() -> void:
		for key in voices.keys():
			_release(key)
		_prune()
		pending.clear()

	func dispose() -> void:
		_reset_voices()
		free_players.clear()
