class AshfoxAmbienceWire:
	# @ashfox:ambience-wire-rules

	static func _box_ordered(box: Dictionary) -> bool:
		for axis in range(3):
			if box["min"][axis] > box["max"][axis]:
				return false
		return true

	static func _boxes_overlap(a: Dictionary, b: Dictionary) -> bool:
		for axis in range(3):
			if a["min"][axis] > b["max"][axis] or b["min"][axis] > a["max"][axis]:
				return false
		return true

	static func _enclosure_error(raw, label: String, index: int, total: int) -> String:
		var err := AshfoxWorldWire._record_error(raw, ENCLOSURE, label, true)
		if err != "":
			return err
		if not _box_ordered(raw):
			return label + " min must not exceed max"
		if raw["openness"] > 1:
			return label + ".openness must be in 0..1"
		var seen := {}
		for other in raw["adjacent"]:
			if not AshfoxWorldWire._whole(other, 0) or other >= total or other == index:
				return label + ".adjacent contains an invalid neighbour index"
			if seen.has(int(other)):
				return label + ".adjacent contains a duplicated index"
			seen[int(other)] = true
		return ""

	static func _enclosures_error(enclosures: Array) -> String:
		for i in range(enclosures.size()):
			var err := _enclosure_error(enclosures[i], "ambience.enclosures[%d]" % i, i, enclosures.size())
			if err != "":
				return err
		for i in range(enclosures.size()):
			for other in enclosures[i]["adjacent"]:
				if not enclosures[int(other)]["adjacent"].has(float(i)) and not enclosures[int(other)]["adjacent"].has(i):
					return "ambience.enclosures[%d].adjacent is asymmetric" % i
		return ""

	static func _shape_error(emitter: Dictionary, label: String) -> String:
		var fields: Array = {"point": ["position"], "box": ["min", "max"], "polyline": ["points"]}[emitter["shape"]]
		for key in ["position", "min", "max", "points"]:
			if emitter.has(key) != fields.has(key):
				return label + " has fields inconsistent with " + str(emitter["shape"]) + " shape"
		if emitter["shape"] == "box" and not _box_ordered(emitter):
			return label + " min must not exceed max"
		if emitter["shape"] == "polyline":
			if emitter["points"].size() < 2:
				return label + ".points must contain at least 2 finite vec3 points"
			for point in emitter["points"]:
				if not AshfoxWorldWire._vec3(point):
					return label + ".points must contain at least 2 finite vec3 points"
		return ""

	static func _emitters_error(emitters: Array, enclosures: Array, presets: Dictionary) -> String:
		for i in range(emitters.size()):
			var emitter = emitters[i]
			var label := "ambience.emitters[%d]" % i
			var err := AshfoxWorldWire._record_error(emitter, EMITTER, label, true)
			if err != "":
				return err
			if emitter["stageMask"] > 15:
				return label + ".stageMask must be in 1..15"
			if not AshfoxWorldWire._whole(emitter["enclosure"], -1) or emitter["enclosure"] >= enclosures.size():
				return label + ".enclosure must be -1 or a valid enclosure index"
			err = _shape_error(emitter, label)
			if err != "":
				return err
			if not presets.has(emitter["preset"]):
				return "ambience.presets is missing used preset " + str(emitter["preset"])
		return ""

	static func _bed_clip_planes_ok(planes: Array) -> bool:
		if planes.size() > 6:
			return false
		for plane in planes:
			if not plane is Array or plane.size() != 4:
				return false
			for coefficient in plane:
				if not AshfoxWorldWire._is_num(coefficient):
					return false
			if plane[0] == 0 and plane[1] == 0 and plane[2] == 0:
				return false
		return true

	static func _beds_error(beds: Array, enclosures: Array, presets: Dictionary) -> String:
		for i in range(beds.size()):
			var bed = beds[i]
			var label := "ambience.beds[%d]" % i
			var err := AshfoxWorldWire._record_error(bed, BED, label, true)
			if err != "":
				return err
			if bed["stageMask"] > 15:
				return label + ".stageMask must be in 1..15"
			if not _box_ordered(bed):
				return label + " min must not exceed max"
			if not _bed_clip_planes_ok(bed["clipPlanes"]):
				return label + ".clipPlanes must contain at most 6 finite planes with nonzero normals"
			if not presets.has(bed["preset"]):
				return "ambience.presets is missing used preset " + str(bed["preset"])
			for enclosure in enclosures:
				if _boxes_overlap(bed, enclosure):
					return label + " overlaps indoor ambience.enclosures"
		return ""

	static func _layer_error(layer, label: String) -> String:
		var err := AshfoxWorldWire._record_error(layer, LAYER, label, true)
		if err != "":
			return err
		if layer["gain"] > 1:
			return label + ".gain must be in (0, 1]"
		if layer["innerRadius"] >= layer["outerRadius"]:
			return label + ".innerRadius must be less than outerRadius"
		if layer["stageMask"] > 15:
			return label + ".stageMask must be in 1..15"
		if layer.has("intervalS"):
			var interval: Array = layer["intervalS"]
			if interval.size() != 2 or not AshfoxWorldWire._is_num(interval[0]) or not AshfoxWorldWire._is_num(interval[1]) or interval[0] <= 0 or interval[0] >= interval[1]:
				return label + ".intervalS must be [minS, maxS] with 0 < minS < maxS"
		return ""

	static func _presets_error(presets: Dictionary) -> String:
		var err := AshfoxWorldWire._record_error(presets, PRESETS, "ambience.presets", true)
		if err != "":
			return err
		for key in presets:
			var label := "ambience.presets." + str(key)
			err = AshfoxWorldWire._record_error(presets[key], PRESET, label, true)
			if err != "":
				return err
			var layers: Array = presets[key]["layers"]
			if layers.is_empty():
				return label + ".layers must not be empty"
			for i in range(layers.size()):
				err = _layer_error(layers[i], "%s.layers[%d]" % [label, i])
				if err != "":
					return err
		return ""

	static func section_error(raw) -> String:
		var err := AshfoxWorldWire._record_error(raw, AMBIENCE, "ambience", true)
		if err != "":
			return err
		err = _enclosures_error(raw["enclosures"])
		if err != "":
			return err
		err = _emitters_error(raw["emitters"], raw["enclosures"], raw["presets"])
		if err != "":
			return err
		err = _beds_error(raw["beds"], raw["enclosures"], raw["presets"])
		if err != "":
			return err
		err = _presets_error(raw["presets"])
		if err != "":
			return err
		return AshfoxWorldWire._record_error(raw["reverb"], REVERB, "ambience.reverb", true) if raw.has("reverb") else ""
