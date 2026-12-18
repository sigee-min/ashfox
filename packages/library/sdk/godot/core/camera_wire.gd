	static func camera_error(value: Variant) -> String:
		var err: String = _record_error(value, SCHEMAS["Camera"], "camera", true)
		if err != "":
			return err
		var e: Dictionary = value.exposure
		if e.targetEv != float(e.exposureEv) + float(e.evCompensation):
			return "camera.exposure invalid targetEv"
		return ""

	static func _camera_records_error(doc: Dictionary) -> String:
		if doc.has("cameraSpawn"):
			var spawn: Dictionary = doc.cameraSpawn
			var e: Dictionary = spawn.camera.exposure
			if e.targetEv != float(e.exposureEv) + float(e.evCompensation):
				return "camera.exposure invalid targetEv"
			if spawn.camera.viewKind != "world_spawn" or spawn.get("fovDeg") != spawn.camera.fov:
				return "cameraSpawn must match world_spawn camera"
		for entry in doc.get("previews", []):
			var e: Dictionary = entry.camera.exposure
			if e.targetEv != float(e.exposureEv) + float(e.evCompensation):
				return "camera.exposure invalid targetEv"
			if entry.camera.viewKind != "world_preview":
				return "preview requires world_preview camera"
		return ""
