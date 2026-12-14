	static func _ambient_error(life: Dictionary) -> String:
		var presets: Dictionary = life.get("ambientPresets", {})
		for key in presets:
			if not AMBIENT_EMITTER.preset[2].has(key):
				return "worldState.life.ambientPresets unknown preset " + key
			var err := _record_error(presets[key], AMBIENT_PRESET, "worldState.life.ambientPresets." + key, true)
			if err != "":
				return err
		for i in range(life.ambientEmitters.size()):
			var item = life.ambientEmitters[i]
			var label := "worldState.life.ambientEmitters[%d]" % i
			var err := _record_error(item, AMBIENT_EMITTER, label, true)
			if err != "":
				return err
			if not presets.has(item.preset) or item.stageMask > 15:
				return label + " requires a resolved preset and stageMask in 1..15"
			var needs_radius: bool = AMBIENT_RULES[item.preset].requiresRadius
			if needs_radius != item.has("radius") or (needs_radius and item.shape != "point"):
				return label + " invalid preset radius or shape"
			if item.shape == "point":
				if not item.has("position") or item.has("min") or item.has("max"):
					return label + " requires only position"
			elif item.has("position") or not item.has("min") or not item.has("max"):
				return label + " requires only bounds"
			else:
				for axis in range(3):
					if item.min[axis] > item.max[axis]:
						return label + " inverted bounds"
		return ""

	static func _weather_error(state: Dictionary) -> String:
		if not state.has("weatherPresets"):
			return ""
		if typeof(state.weatherPresets) != TYPE_ARRAY:
			return "worldState.weatherPresets must be a list"
		var rows: Array = state.weatherPresets
		for i in range(rows.size()):
			var err := _record_error(rows[i], WEATHER_PRESET, "worldState.weatherPresets[%d]" % i, false)
			if err != "":
				return err
		return ""
