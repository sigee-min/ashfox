	func _bus(label: String, effect: AudioEffect, target: String) -> String:
		var index: int = AudioServer.bus_count
		AudioServer.add_bus()
		var bus: String = "Ashfox_%d_%s" % [get_instance_id(), label]
		AudioServer.set_bus_name(index, bus)
		AudioServer.set_bus_send(index, target)
		AudioServer.add_bus_effect(index, effect)
		return bus

	func _remove_bus(bus: String) -> void:
		var index: int = AudioServer.get_bus_index(bus)
		if index > 0:
			AudioServer.remove_bus(index)

	func _set_gain(bus: String, gain_db: float) -> void:
		AudioServer.set_bus_volume_db(AudioServer.get_bus_index(bus), gain_db)

	func _reverb_bus(space: String, impulse: AudioStream) -> String:
		var effect: AudioEffectReverb = AudioEffectReverb.new()
		effect.room_size = clampf(impulse.get_length(), 0, 1)
		return _bus(space, effect, "Master")

	func _new_player() -> AudioStreamPlayer3D:
		var player: AudioStreamPlayer3D = AudioStreamPlayer3D.new()
		player.attenuation_model = AudioStreamPlayer3D.ATTENUATION_DISABLED
		player.attenuation_filter_db = 0
		parent.add_child(player)
		return player
