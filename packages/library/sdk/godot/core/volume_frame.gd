	# The world publishes a snapshot. Only the render thread advances jitter
	# and writes camera and per-eye projection data into its private copy.
	var _lock := Mutex.new()
	var _snapshot := PackedFloat32Array()
	var _scale := 0.0
	var _frame := 0
	var _dispatches := 0

	func dispatches() -> int:
		_lock.lock()
		var result := _dispatches
		_lock.unlock()
		return result

	static func has_light(data: PackedFloat32Array) -> bool:
		# The packed header ends with settings. Read sun_power.w and settings.z.
		return data.size() >= 52 and (data[43] > 0.0 or int(data[50]) > 0)

	func publish(data: PackedFloat32Array, scale: float) -> void:
		_lock.lock()
		_snapshot = data
		_scale = scale
		_lock.unlock()

	func _record_dispatch() -> void:
		_lock.lock()
		_dispatches += 1
		_lock.unlock()

	func _next_jitter() -> float:
		var jitter := (_frame + 0.5) / VOLUME_JITTER
		_frame = (_frame + 1) % VOLUME_JITTER
		return jitter

	static func _apply_view(data: PackedFloat32Array, camera: Transform3D, jitter: float) -> void:
		var view := camera.affine_inverse()
		data[32] = camera.basis.x.y
		data[33] = camera.basis.y.y
		data[34] = camera.basis.z.y
		data[35] = camera.origin.y - data[35]
		_transform(data, 36, Transform3D(view.basis, Vector3.ZERO))
		data[47] = jitter
		for i in range(int(data[50])):
			_transform(data, 52 + i * 8, view)

	static func _apply_projection(data: PackedFloat32Array, projection: Projection) -> void:
		_matrix(data, 0, projection)
		_matrix(data, 16, projection.inverse())

	static func _transform(data: PackedFloat32Array, index: int, transform: Transform3D) -> void:
		var p := transform * Vector3(data[index], data[index+1], data[index+2])
		data[index] = p.x
		data[index+1] = p.y
		data[index+2] = p.z

	static func _matrix(data: PackedFloat32Array, index: int, matrix: Projection) -> void:
		for col in range(4):
			for row in range(4):
				data[index + col * 4 + row] = matrix[col][row]
