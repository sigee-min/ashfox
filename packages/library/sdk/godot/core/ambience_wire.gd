class AshfoxAmbienceWire:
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

	static func _enclosures_error(enclosures: Array) -> String:
		var links := []
		var total := enclosures.size()
		for i in range(total):
			var raw: Dictionary = enclosures[i]
			var label := "ambience.enclosures[%d]" % i
			if not _box_ordered(raw):
				return label + " min must not exceed max"
			var seen := {}
			for other in raw["adjacent"]:
				if not AshfoxWorldWire._whole(other, 0) or other >= total or other == i:
					return label + ".adjacent contains an invalid neighbour index"
				var target := int(other)
				if seen.has(target):
					return label + ".adjacent contains a duplicated index"
				seen[target] = true
			links.append(seen)
		for i in range(total):
			for other in enclosures[i]["adjacent"]:
				if not links[int(other)].has(i):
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
		return {"min": low, "max": high, "left": bounds_tree(boxes, ids.slice(0, mid)), "right": bounds_tree(boxes, ids.slice(mid))}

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

	static func section_error(raw) -> String:
		var err := AshfoxWorldWire._record_error(raw, AshfoxWorldWire.SCHEMAS["Ambience"], "ambience", true)
		if err != "":
			return err
		var enclosures: Array = raw["enclosures"]
		err = _enclosures_error(enclosures)
		if err != "":
			return err
		var presets: Dictionary = raw["presets"]
		var used := {}
		var emitters: Array = raw["emitters"]
		for i in range(emitters.size()):
			var emitter: Dictionary = emitters[i]
			var label := "ambience.emitters[%d]" % i
			if not AshfoxWorldWire._whole(emitter["enclosure"], -1) or emitter["enclosure"] >= enclosures.size():
				return label + ".enclosure must be -1 or a valid enclosure index"
			err = _shape_error(emitter, label)
			if err != "":
				return err
			var preset: String = emitter["preset"]
			used[preset] = true
			if not presets.has(preset):
				return "ambience.presets is missing used preset " + str(preset)
		var beds: Array = raw["beds"]
		var tree := {}
		for i in range(beds.size()):
			var bed: Dictionary = beds[i]
			var label := "ambience.beds[%d]" % i
			if not _box_ordered(bed):
				return label + " min must not exceed max"
			if not _bed_clip_planes_ok(bed["clipPlanes"]):
				return label + ".clipPlanes must contain at most 6 finite planes with nonzero normals"
			var preset: String = bed["preset"]
			used[preset] = true
			if not presets.has(preset):
				return "ambience.presets is missing used preset " + str(preset)
			if not enclosures.is_empty():
				if tree.is_empty():
					tree = bounds_tree(enclosures, range(enclosures.size()))
				if _hits_enclosure(bed, tree):
					return label + " overlaps indoor ambience.enclosures"
		for key in presets.keys():
			if not used.has(key):
				return "ambience.presets unknown field " + str(key)
			var layers: Array = presets[key]["layers"]
			for i in range(layers.size()):
				var layer: Dictionary = layers[i]
				var label := "ambience.presets.%s.layers[%d]" % [str(key), i]
				if layer["innerRadius"] >= layer["outerRadius"]:
					return label + ".innerRadius must be less than outerRadius"
				if layer.has("intervalS"):
					var iv: Array = layer["intervalS"]
					if iv.size() != 2 or not AshfoxWorldWire._is_num(iv[0]) or not AshfoxWorldWire._is_num(iv[1]) or iv[0] <= 0 or iv[0] >= iv[1]:
						return label + ".intervalS must be [minS, maxS] with 0 < minS < maxS"
		return ""
