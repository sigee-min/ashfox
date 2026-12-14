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

	static func _enclosure_error(raw, label: String, index: int, total: int, seen: Dictionary) -> String:
		var err := AshfoxWorldWire._record_error(raw, ENCLOSURE, label, true)
		if err != "":
			return err
		if not _box_ordered(raw):
			return label + " min must not exceed max"
		if raw["openness"] > 1:
			return label + ".openness must be in 0..1"
		for other in raw["adjacent"]:
			if not AshfoxWorldWire._whole(other, 0) or other >= total or other == index:
				return label + ".adjacent contains an invalid neighbour index"
			var target := int(other)
			if seen.has(target):
				return label + ".adjacent contains a duplicated index"
			seen[target] = true
		return ""

	static func _enclosures_error(enclosures: Array) -> String:
		var links := []
		for i in range(enclosures.size()):
			var seen := {}
			var err := _enclosure_error(enclosures[i], "ambience.enclosures[%d]" % i, i, enclosures.size(), seen)
			if err != "":
				return err
			links.append(seen)
		for i in range(enclosures.size()):
			for other in enclosures[i]["adjacent"]:
				var reverse: Dictionary = links[int(other)]
				if not reverse.has(i):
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

	static func _emitters_error(emitters: Array, enclosures: Array, presets: Dictionary, used: Dictionary) -> String:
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
			var preset: String = emitter["preset"]
			used[preset] = true
			if not presets.has(preset):
				return "ambience.presets is missing used preset " + str(preset)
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

	# Split where lower bounds vary most. Keep wire numbers in arrays to avoid Vector3 rounding.
	static func bounds_tree(boxes: Array, ids: Array) -> Dictionary:
		if ids.is_empty():
			return {}
		if ids.size() == 1:
			return boxes[ids[0]]
		var low: Array = boxes[ids[0]]["min"].slice(0)
		var far := low.slice(0)
		var high: Array = boxes[ids[0]]["max"].slice(0)
		for id in ids:
			var box: Dictionary = boxes[id]
			for axis in range(3):
				if box["min"][axis] < low[axis]:
					low[axis] = box["min"][axis]
				if box["min"][axis] > far[axis]:
					far[axis] = box["min"][axis]
				if box["max"][axis] > high[axis]:
					high[axis] = box["max"][axis]
		var split := 0
		for axis in range(3):
			if float(far[axis]) - low[axis] > float(far[split]) - low[split]:
				split = axis
		ids.sort_custom(func(a, b): return _before(boxes, split, a, b))
		var mid := floori(ids.size() * 0.5)
		var left := bounds_tree(boxes, ids.slice(0, mid))
		var right := bounds_tree(boxes, ids.slice(mid))
		return {"min": low, "max": high, "left": left, "right": right}

	static func _before(boxes: Array, axis: int, a: int, b: int) -> bool:
		var x = boxes[a]["min"][axis]
		var y = boxes[b]["min"][axis]
		return a < b if x == y else x < y

	static func _hits_enclosure(bed: Dictionary, node: Dictionary) -> bool:
		if not _boxes_overlap(bed, node):
			return false
		if not node.has("left"):
			return true
		return _hits_enclosure(bed, node["left"]) or _hits_enclosure(bed, node["right"])

	static func _bed_error(bed, label: String, presets: Dictionary, used: Dictionary) -> String:
		var err := AshfoxWorldWire._record_error(bed, BED, label, true)
		if err != "":
			return err
		if bed["stageMask"] > 15:
			return label + ".stageMask must be in 1..15"
		if not _box_ordered(bed):
			return label + " min must not exceed max"
		if not _bed_clip_planes_ok(bed["clipPlanes"]):
			return label + ".clipPlanes must contain at most 6 finite planes with nonzero normals"
		var preset: String = bed["preset"]
		used[preset] = true
		if not presets.has(preset):
			return "ambience.presets is missing used preset " + str(preset)
		return ""

	static func _beds_error(beds: Array, enclosures: Array, presets: Dictionary, used: Dictionary) -> String:
		var tree := {}
		for i in range(beds.size()):
			var bed = beds[i]
			var label := "ambience.beds[%d]" % i
			var err := _bed_error(bed, label, presets, used)
			if err != "":
				return err
			if enclosures.is_empty():
				continue
			if tree.is_empty():
				tree = bounds_tree(enclosures, range(enclosures.size()))
			if _hits_enclosure(bed, tree):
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

	static func _presets_error(presets: Dictionary, used: Dictionary) -> String:
		for key in presets.keys():
			if not used.has(key):
				return "ambience.presets unknown field " + str(key)
			var label := "ambience.presets." + str(key)
			var err := AshfoxWorldWire._record_error(presets[key], PRESET, label, true)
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
		var used := {}
		err = _emitters_error(raw["emitters"], raw["enclosures"], raw["presets"], used)
		if err != "":
			return err
		err = _beds_error(raw["beds"], raw["enclosures"], raw["presets"], used)
		if err != "":
			return err
		err = _presets_error(raw["presets"], used)
		if err != "":
			return err
		return AshfoxWorldWire._record_error(raw["reverb"], REVERB, "ambience.reverb", true) if raw.has("reverb") else ""
