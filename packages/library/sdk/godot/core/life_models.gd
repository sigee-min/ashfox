class AshfoxLifeModels:
	# @ashfox:life-paths
	# @ashfox:vehicle-models

	static func _valid_bat_version(path: String, version: Variant) -> bool:
		var supported: int = AshfoxGameWire.GAME_LIMITS["crowdBatVersion"]
		if AshfoxWorldWire._whole(version, 1) and version == supported:
			return true
		push_error("BAT sidecar %s received schema version %s, supported version %d. Re-export the model." % [path, str(version), supported])
		return false

	static func read(life: Dictionary, base_dir: String, models: Dictionary) -> bool:
		var ids: Array = life.get("archetypes", []).duplicate()
		for animal in life.get("animals", []):
			ids.append(animal.get("species", ""))
		if not life.get("flocks", []).is_empty():
			ids.append("@ashfox:life-flock")
		for vehicle in life.get("vehicles", []):
			ids.append(VEHICLES.get(vehicle.get("kind", ""), ""))
		for id in ids:
			if models.has(id):
				continue
			if not FILES.has(id):
				return false
			var paths: Array = FILES[id]
			var glb := FileAccess.get_file_as_bytes(base_dir.path_join(paths[0]))
			if glb.size() < 12 or glb.decode_u32(0) != 0x46546c67:
				return false
			var model := {"glb": glb}
			if paths.size() == 3:
				var bat := FileAccess.get_file_as_bytes(base_dir.path_join(paths[1]))
				var path := base_dir.path_join(paths[2])
				var meta = JSON.parse_string(FileAccess.get_file_as_string(path))
				if not meta is Dictionary:
					return false
				if not _valid_bat_version(path, meta.get("schemaVersion")) or not meta.get("clips") is Dictionary:
					return false
				if bat.is_empty() or bat.size() != int(meta.get("width", 0)) * int(meta.get("height", 0)) * 8:
					return false
				model["bat"] = bat
				model["meta"] = meta
			models[id] = model
		return true
