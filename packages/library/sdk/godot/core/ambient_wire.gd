	static func _ambient_error(life: Dictionary) -> String:
		var presets: Dictionary = life.get("ambientPresets", {})
		for key in presets:
			var err := _record_error(presets[key], AMBIENT_PRESET, "worldState.life.ambientPresets." + key, true)
			if err != "":
				return err
			var row: Dictionary = presets[key]
			if not AMBIENT_RULES.has(key) or row.has("initSpeedY") or row.has("spreadSpeed") or row.has("requiresRadius") or row.has("condition"):
				if not row.has("initSpeedY") or not row.has("spreadSpeed") or not row.has("requiresRadius"):
					return "worldState.life.ambientPresets incomplete effect " + key
		for i in range(life.ambientEmitters.size()):
			var item = life.ambientEmitters[i]
			var label := "worldState.life.ambientEmitters[%d]" % i
			var err := _record_error(item, AMBIENT_EMITTER, label, true)
			if err != "":
				return err
			if not presets.has(item.preset) or item.stageMask > 15:
				return label + " requires a resolved preset and stageMask in 1..15"
			var effect: Dictionary = presets[item.preset]
			var needs_radius: bool = effect.get("requiresRadius", false)
			if not effect.has("requiresRadius"):
				needs_radius = AMBIENT_RULES[item.preset].requiresRadius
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
			var row: Dictionary = rows[i]
			if row.has("response"):
				var r: Dictionary = row.response
				var label := "worldState.weatherPresets[%d].response" % i
				for key in r:
					if not WEATHER_RESPONSE_FIELDS.has(key) and key != "impact":
						return "%s has unknown field '%s'" % [label, key]
				err = _record_error(r, WEATHER_RESPONSE_FIELDS, label, false)
				if err != "":
					return err
				var bad_impact: bool = not r.has("impact") or (r.impact != null and (typeof(r.impact) != TYPE_STRING or String(r.impact).is_empty()))
				var bad_unit: bool = r.wetness > 1 or r.cloud > 1 or (r.has("rain") and r.rain > 1) or (r.has("puddleLevel") and r.puddleLevel > 1)
				if bad_impact or bad_unit:
					return label + " invalid response"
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
					if not presets.has(effect) or (r.impact != null and (typeof(r.impact) != TYPE_STRING or r.impact == "" or not presets.has(r.impact))):
						return label + " unresolved effect"
		return ""
