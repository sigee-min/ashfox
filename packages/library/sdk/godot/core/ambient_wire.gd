	static func _ambient_error(life: Dictionary) -> String:
		var presets: Dictionary = life.get("ambientPresets", {})
		for key in presets:
			var row: Dictionary = presets[key]
			if not AMBIENT_RULES.has(key) or row.has("initSpeedY") or row.has("spreadSpeed") or row.has("requiresRadius") or row.has("condition"):
				if not row.has("initSpeedY") or not row.has("spreadSpeed") or not row.has("requiresRadius"):
					return "worldState.life.ambientPresets incomplete effect " + key
		for i in range(life.ambientEmitters.size()):
			var item: Dictionary = life.ambientEmitters[i]
			var label := "worldState.life.ambientEmitters[%d]" % i
			if not presets.has(item.preset):
				return label + " requires a resolved preset"
			var effect: Dictionary = presets[item.preset]
			var needs_radius: bool = effect.get("requiresRadius", AMBIENT_RULES[item.preset].requiresRadius if AMBIENT_RULES.has(item.preset) else false)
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
			var err := _record_error(rows[i], SCHEMAS["WeatherPreset"], "worldState.weatherPresets[%d]" % i, false)
			if err != "":
				return err
			var row: Dictionary = rows[i]
			if row.has("response"):
				var r: Dictionary = row.response
				var label := "worldState.weatherPresets[%d].response" % i
				var effect = row.get("precipPreset")
				if effect == null and r.impact != null:
					return label + " impact requires precipitation"
				if effect != null and (typeof(effect) != TYPE_STRING or effect == "" or row.precipKind == "none"):
					return label + " invalid effect"
				if effect != null and row.get("precipIntensity", 1) != 0:
					var life = state.get("life")
					if typeof(life) != TYPE_DICTIONARY or typeof(life.get("ambientPresets")) != TYPE_DICTIONARY:
						return label + " missing effects"
					var presets: Dictionary = life.ambientPresets
					if not presets.has(effect) or (r.impact != null and not presets.has(r.impact)):
						return label + " unresolved effect"
		return ""
