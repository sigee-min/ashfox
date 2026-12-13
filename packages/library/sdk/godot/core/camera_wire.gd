	static func camera_error(value: Variant) -> String:
		var err: String = _record_error(value, CAMERA, "camera", true)
		if err != "":
			return err
		var e: Dictionary = value.exposure
		err = _record_error(e, EXPOSURE, "camera.exposure", true)
		if err != "":
			return err
		if value.distance < LENS.minDistance or value.distance > LENS.maxFinite:
			return "camera.distance must fit positive Float32"
		if value.aperture < LENS.minAperture or value.aperture > LENS.maxFinite:
			return "camera.aperture out of bounds"
		if value.maxCocPx > 0 and value.maxCocPx < LENS.minCocPx:
			return "camera.maxCocPx too small"
		if value.fov < LENS.minFov or value.fov > LENS.maxFov or value.maxCocPx > LENS.maxCocPx:
			return "camera lens out of bounds"
		if e.minEv > e.maxEv or e.targetEv != float(e.exposureEv) + float(e.evCompensation):
			return "camera.exposure invalid range or targetEv"
		if e.targetEv < -126 or e.targetEv > 127:
			return "camera.exposure.targetEv out of bounds"
		if e.mode == "auto" and (e.targetEv + e.minEv < -126 or e.targetEv + e.maxEv > 127):
			return "camera.exposure auto range out of bounds"
		return ""

	static func _camera_records_error(doc: Dictionary) -> String:
		if doc.has("cameraSpawn"):
			var spawn: Dictionary = doc.cameraSpawn
			var err: String = _record_error(spawn, SPAWN, "cameraSpawn", true)
			if err != "":
				return err
			err = camera_error(spawn.camera)
			if err != "":
				return err
			if spawn.camera.viewKind != "world_spawn" or spawn.get("fovDeg") != spawn.camera.fov:
				return "cameraSpawn must match world_spawn camera"
		var names: Dictionary = {}
		for entry in doc.get("previews", []):
			var err: String = _record_error(entry, PREVIEW, "preview", true)
			if err != "":
				return err
			if names.has(entry.name):
				return "Invalid or duplicate preview name"
			err = camera_error(entry.camera)
			if err != "":
				return err
			if entry.camera.viewKind != "world_preview":
				return "preview requires world_preview camera"
			names[entry.name] = true
		return ""
