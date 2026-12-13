# Port of spec/pointShadows.ts. Cube faces follow +X,-X,+Y,-Y,+Z,-Z.
class PointSchedule:
	var cubes := {}

	# Compare at camera precision, including radii that round down to the near plane.
	static func renderable(radius: float) -> bool:
		var planes := Vector2(FACE_NEAR, radius)
		return planes.y > planes.x and is_finite(planes.y)

	static func face_mask(position: Vector3, radius: float, bounds: AABB) -> int:
		var low := bounds.position - position
		var high := bounds.end - position
		var nearest := low.max(-high).max(Vector3.ZERO)
		var mask := 0
		for axis in range(3):
			var u := nearest[(axis + 1) % 3]
			var v := nearest[(axis + 2) % 3]
			for side in range(2):
				var first := -high[axis] if side else low[axis]
				var depth := maxf(maxf(FACE_NEAR, maxf(u, v)), first)
				var farthest := -low[axis] if side else high[axis]
				if depth <= farthest and depth * depth + u * u + v * v <= radius * radius:
					mask |= 1 << (axis * 2 + side)
		return mask

	func activate(id: int, position: Vector3, radius: float, frame: int) -> void:
		if not renderable(radius):
			cubes.erase(id)
			return
		if cubes.has(id) and cubes[id].position == position and cubes[id].radius == radius:
			return
		var since := []
		since.resize(FACE_COUNT)
		since.fill(frame)
		var all_faces := (1 << FACE_COUNT) - 1
		cubes[id] = {"position": position, "radius": radius, "since": since, "dirty": all_faces, "missing": all_faces, "ready": -1}

	func invalidate(bounds: AABB, frame: int) -> void:
		for cube in cubes.values():
			var hit := face_mask(cube.position, cube.radius, bounds)
			var added := hit & ~int(cube.dirty)
			for face in range(FACE_COUNT):
				if added & (1 << face):
					cube.since[face] = frame
			cube.dirty |= hit

	static func _older(a: Dictionary, b: Dictionary) -> bool:
		if a.since != b.since:
			return a.since < b.since
		if a.light != b.light:
			return a.light < b.light
		return a.face < b.face

	# In oldest order, removing the preferred face shifts only the later deadlines.
	static func _choose(pending: Array, frame: int, budget: int, slots: int) -> int:
		var preferred := 0
		for i in range(pending.size()):
			if pending[i].activating:
				preferred = i
				break
		for i in range(pending.size()):
			if i == preferred:
				continue
			var future := maxi(0, pending[i].since + FACE_AGE - 1 - frame)
			var rank := i + 1 if i < preferred else i
			if rank > slots + future * budget:
				return 0
		return preferred

	func plan(frame: int, budget: int) -> Array:
		var pending := []
		for id in cubes.keys():
			var cube: Dictionary = cubes[id]
			for face in range(FACE_COUNT):
				if cube.dirty & (1 << face):
					pending.append({"light": id, "face": face, "since": cube.since[face], "activating": cube.missing != 0})
		pending.sort_custom(_older)
		var jobs := []
		while jobs.size() < budget and not pending.is_empty():
			var index := _choose(pending, frame, budget, budget - jobs.size() - 1)
			var chosen: Dictionary = pending.pop_at(index)
			jobs.append(chosen)
		return jobs

	func complete(job: Dictionary, frame: int) -> void:
		var cube: Dictionary = cubes[job.light]
		var keep := ~(1 << int(job.face))
		cube.dirty &= keep
		cube.missing &= keep
		if cube.missing == 0 and cube.ready < 0:
			cube.ready = frame

	func fade(id: int, frame: int) -> float:
		if not cubes.has(id) or cubes[id].ready < 0:
			return 0.0
		return clampf(float(frame - cubes[id].ready + 1) / FADE_FRAMES, 0, 1)
