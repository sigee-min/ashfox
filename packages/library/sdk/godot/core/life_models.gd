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

	static func _valid_stages(raw: Variant) -> bool:
		if not raw is Array:
			return false
		for s in raw:
			if typeof(s) != TYPE_STRING or not AshfoxWorldWire.TIME_STAGES.has(s):
				return false
		return true

	static func _valid_points(raw: Variant) -> bool:
		if not raw is Array:
			return false
		for pt in raw:
			if not AshfoxWorldWire._vec3(pt):
				return false
		return true

	static func _valid_stops(stops: Variant, point_count: int) -> bool:
		if not stops is Array:
			return false
		for s in stops:
			if not s is Dictionary:
				return false
			if not s.has("at") or not AshfoxWorldWire._whole(s["at"], 0.0):
				return false
			if point_count > 0 and float(s["at"]) >= float(point_count):
				return false
			if not s.has("dwellS") or not AshfoxWorldWire._is_num(s["dwellS"]) or float(s["dwellS"]) < 0.0:
				return false
			if not s.has("facingDeg") or not AshfoxWorldWire._is_num(s["facingDeg"]):
				return false
			if not s.has("activity") or typeof(s["activity"]) != TYPE_STRING or String(s["activity"]).is_empty():
				return false
			if s.has("seat") and not AshfoxWorldWire._vec3(s["seat"]):
				return false
		return true

	static func _valid_loops(raw: Variant) -> bool:
		if not raw is Array:
			return false
		for loop in raw:
			if not loop is Dictionary:
				return false
			if loop.has("stages") and not _valid_stages(loop["stages"]):
				return false
			var pt_count := 0
			if loop.has("points"):
				if not _valid_points(loop["points"]):
					return false
				pt_count = (loop["points"] as Array).size()
			if loop.has("stops") and not _valid_stops(loop["stops"], pt_count):
				return false
		return true

	static func _valid_holds(raw: Variant, point_count: int) -> bool:
		if not raw is Array:
			return false
		for h in raw:
			if not h is Dictionary:
				return false
			if not h.has("at") or not AshfoxWorldWire._whole(h["at"], 0.0):
				return false
			if point_count > 0 and float(h["at"]) >= float(point_count):
				return false
			if not h.has("dwellS") or not AshfoxWorldWire._is_num(h["dwellS"]) or float(h["dwellS"]) < 0.0:
				return false
		return true

	static func _opt_pos(d: Dictionary, key: String) -> bool:
		return not d.has(key) or (AshfoxWorldWire._is_num(d[key]) and float(d[key]) > 0.0)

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
			if resident.has("loops") and not _valid_loops(resident["loops"]):
				return false
		for animal in life.get("animals", []):
			if not animal is Dictionary or not _valid(animal.get("feed")) or float(animal.get("scale", 0)) <= 0:
				return false
			if not _opt_pos(animal, "speedMps") or (animal.has("loops") and not _valid_loops(animal["loops"])):
				return false
			if not _bind(roles, animal.get("species"), "animal:" + animal.feed + ":" + str(animal.scale)):
				return false
		for flock in life.get("flocks", []):
			if not flock is Dictionary or not _bind(roles, flock.get("model"), "flock"):
				return false
			if not _opt_pos(flock, "radius") or (flock.has("count") and not AshfoxWorldWire._whole(flock["count"], 1.0)):
				return false
			if (flock.has("center") and not AshfoxWorldWire._vec3(flock["center"])) or (flock.has("stages") and not _valid_stages(flock["stages"])):
				return false
		for vehicle in life.get("vehicles", []):
			if not vehicle is Dictionary or not _valid(vehicle.get("kind")) or not _bind(roles, vehicle.get("model"), "vehicle"):
				return false
			if not _opt_pos(vehicle, "speedMps") or (vehicle.has("phase") and not AshfoxWorldWire._is_num(vehicle["phase"])):
				return false
			if (vehicle.has("closed") and typeof(vehicle["closed"]) != TYPE_BOOL) or (vehicle.has("color") and not AshfoxWorldWire._whole(vehicle["color"], 0.0)):
				return false
			if vehicle.has("stages") and not _valid_stages(vehicle["stages"]):
				return false
			var v_pts := 0
			if vehicle.has("points"):
				if not _valid_points(vehicle["points"]):
					return false
				v_pts = (vehicle["points"] as Array).size()
			if vehicle.has("holds") and not _valid_holds(vehicle["holds"], v_pts):
				return false
		for id in roles:
			var base := "npcs/" + str(id)
			var paths := [base + ".glb"]
			if roles[id] != "vehicle":
				paths.append_array([base + ".bat.bin", base + ".bat.json"])
			var glb := FileAccess.get_file_as_bytes(base_dir.path_join(paths[0]))
			if AshfoxWorldBatch._parse_glb_chunks(glb).is_empty():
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
				if not AshfoxRuntime._valid_bat_size(bat, int(meta.get("width", 0)), int(meta.get("height", 0))):
					return false
				model["bat"] = bat
				model["meta"] = meta
			models[id] = model
		return true
