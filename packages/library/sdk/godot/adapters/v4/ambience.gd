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
