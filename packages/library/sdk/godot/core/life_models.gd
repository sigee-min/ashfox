class AshfoxLifeModels:

	static func _valid_bat_version(path: String, version: Variant) -> bool:
		var supported: int = AshfoxGameWire.GAME_LIMITS["crowdBatVersion"]
		if AshfoxWorldWire._whole(version, 1) and version == supported:
			return true
		push_error("BAT sidecar %s received schema version %s, supported version %d. Re-export the model." % [path, str(version), supported])
		return false

	static func _valid(id: Variant) -> bool:
		return id is String and RegEx.create_from_string("^[A-Za-z_][A-Za-z0-9_]*\\z").search(id) != null

	static func _bind(roles: Dictionary, id: Variant, role: String) -> bool:
		if not _valid(id) or roles.get(id, role) != role:
			return false
		roles[id] = role
		return true

	static func read(life: Dictionary, base_dir: String, models: Dictionary) -> bool:
		if not life.get("residentModels") is Array:
			return false
		var roles := {}
		for id in life.residentModels:
			if roles.has(id) or not _bind(roles, id, "resident"):
				return false
		for resident in life.get("residents", []):
			if not resident is Dictionary or not roles.has(resident.get("model")) or float(resident.get("speedMps", 0)) <= 0 or resident.get("carry") not in ["none", "night", "dusk"]:
				return false
		for animal in life.get("animals", []):
			if not animal is Dictionary or not _valid(animal.get("feed")) or float(animal.get("scale", 0)) <= 0 or animal.get("species") == "@ashfox:life-flock":
				return false
			if not _bind(roles, animal.get("species"), "animal:" + animal.feed + ":" + str(animal.scale)):
				return false
		if not life.get("flocks", []).is_empty() and not _bind(roles, "@ashfox:life-flock", "flock"):
			return false
		for vehicle in life.get("vehicles", []):
			if not vehicle is Dictionary or not _valid(vehicle.get("kind")) or not _bind(roles, vehicle.get("model"), "vehicle"):
				return false
		for id in roles:
			var base := "npcs/" + str(id)
			var paths := [base + ".glb"]
			if roles[id] != "vehicle":
				paths.append_array([base + ".bat.bin", base + ".bat.json"])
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
