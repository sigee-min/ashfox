	func _index_point_sources() -> void:
		var state: Dictionary = manifest.get("worldState", {})
		var id := 0
		for field in ["nightLights", "interiorLights", "subterraneanLights"]:
			for data in state.get(field, []):
				var p: Array = data.position
				var pos := Vector3(p[0], p[1], p[2])
				var cell := Vector2i((Vector2(pos.x, pos.z) / BIN_M).floor())
				if not _bins.has(cell):
					_bins[cell] = []
				_bins[cell].append({"id": id, "position": pos, "data": data, "outdoor": field == "nightLights"})
				id += 1

	func _outdoor_gain() -> float:
		var t := WORLD_ATMO_TUNING
		match active_time_stage:
			"night":
				var urban: bool = manifest.worldState.get("atmosphereProfile") == "modern_urban"
				return t.outdoorLightGain * (t.outdoorUrbanNightLevel if urban else t.outdoorNightLevel)
			"golden_hour":
				return t.outdoorLightGain * t.outdoorGoldenHourLevel
			"dawn":
				return t.outdoorLightGain * t.outdoorDawnLevel
		return 0.0

	func _nearby(focus: Vector3) -> Array:
		var cell := Vector2i((Vector2(focus.x, focus.z) / BIN_M).floor())
		var level := _outdoor_gain()
		var ranked := []
		for x in range(-1, 2):
			for z in range(-1, 2):
				for entry in _bins.get(cell + Vector2i(x, z), []):
					if entry.outdoor and level <= 0:
						continue
					entry.distance = focus.distance_squared_to(entry.position)
					if entry.distance <= BIN_M * BIN_M:
						ranked.append(entry)
		ranked.sort_custom(func(a, b): return a.distance < b.distance if a.distance != b.distance else a.id < b.id)
		return ranked.slice(0, _tier.maxPointLights)
