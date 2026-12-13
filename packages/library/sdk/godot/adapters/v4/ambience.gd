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

	func _bus(label: String, effect: AudioEffect, target: String) -> String:
		var index := AudioServer.bus_count
		AudioServer.add_bus()
		var bus := "Ashfox_%d_%s" % [get_instance_id(), label]
		AudioServer.set_bus_name(index, bus)
		AudioServer.set_bus_send(index, target)
		AudioServer.add_bus_effect(index, effect)
		return bus

	func _room_send(id: int) -> String:
		if id < 0:
			return "Master"
		var space: String = mix.wire.enclosures[id].space
		var ir: String = mix.wire.get("reverb", {}).get(space, "")
		if ir.is_empty() or not host._audio_streams.has(ir):
			return "Master"
		if not reverbs.has(space):
			var effect := AudioEffectReverb.new()
			var impulse: AudioStream = host._audio_streams[ir]
			effect.room_size = clampf(impulse.get_length(), 0, 1)
			reverbs[space] = _bus(space, effect, "Master")
		return reverbs[space]

	func _route(id: int, room: int) -> String:
		if not filters.has(id):
			var low := AudioEffectLowPassFilter.new()
			var send := _room_send(id)
			var bus := _bus(str(id), low, send)
			var occ := mix.occlusion(room, id)
			low.cutoff_hz = occ.lowPassHz
			AudioServer.set_bus_volume_db(AudioServer.get_bus_index(bus), occ.gainDb)
			filters[id] = {"name": bus, "low": low, "send": send, "gain": occ.gain}
		return filters[id].name

	func _transition(room: int, dt: float) -> void:
		var alpha := AmbienceMath.alpha(dt, fade)
		for id in filters:
			var occ := mix.occlusion(room, id)
			var entry: Dictionary = filters[id]
			entry.low.cutoff_hz = lerpf(entry.low.cutoff_hz, occ.lowPassHz, alpha)
			entry.gain = lerpf(entry.gain, occ.gain, alpha)
			AudioServer.set_bus_volume_db(AudioServer.get_bus_index(entry.name), linear_to_db(entry.gain))

	func _remove_bus(bus: String) -> void:
		var index := AudioServer.get_bus_index(bus)
		if index > 0:
			AudioServer.remove_bus(index)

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

	func _release(key: int) -> void:
		var player: AudioStreamPlayer3D = voices[key].player
		player.stop()
		player.stream = null
		player.bus = "Master"
		free_players.append(player)
		voices.erase(key)

	func _start(choice: Dictionary, room: int, point: Vector3) -> void:
		var player: AudioStreamPlayer3D
		if free_players.is_empty():
			player = AudioStreamPlayer3D.new()
			player.attenuation_model = AudioStreamPlayer3D.ATTENUATION_DISABLED
			player.attenuation_filter_db = 0
			parent.add_child(player)
		else:
			player = free_players.pop_back()
		var layer: Dictionary = choice.track.layer
		player.volume_db = -120.0
		player.global_position = mix.position(choice.track.source, point)
		player.bus = _route(choice.bus, room)
		if not host.configure_audio_player(layer.sound, player):
			free_players.append(player)
			return
		voices[choice.key] = {"player": player, "choice": choice, "gain": 0.0, "target": choice.gain, "end": deadline}
		if layer.has("intervalS"):
			next_shot[choice.key] = clock + player.stream.get_length() + randf_range(layer.intervalS[0], layer.intervalS[1])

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
