class AmbientVolume extends CompositorEffect:
	var _device: RenderingDevice
	var _program := RID()
	var _pipeline := RID()
	var _sampler := RID()
	var _input := RID()
	var _target := RID()
	var _size := Vector2i.ZERO
	var _lock := Mutex.new()
	var _snapshot := PackedFloat32Array()
	var _scale := 0.0
	var _frame := 0
	var _dispatches := 0
	var _failed := false

	func dispatches() -> int:
		_lock.lock()
		var result := _dispatches
		_lock.unlock()
		return result

	func _init() -> void:
		effect_callback_type = EFFECT_CALLBACK_TYPE_PRE_TRANSPARENT
		access_resolved_depth = true
		access_resolved_color = true

	func publish(data: PackedFloat32Array, scale: float) -> void:
		_lock.lock()
		_snapshot = data
		_scale = scale
		_lock.unlock()

	func _prepare(size: Vector2i, bytes: int) -> bool:
		if _failed:
			return false
		if not _program.is_valid():
			_device = RenderingServer.get_rendering_device()
			if _device == null:
				return false
			var source := RDShaderSource.new()
			source.source_compute = VOLUME_SOURCE
			var spirv := _device.shader_compile_spirv_from_source(source)
			if spirv.compile_error_compute != "":
				push_error(spirv.compile_error_compute)
				_failed = true
				return false
			_program = _device.shader_create_from_spirv(spirv)
			_pipeline = _device.compute_pipeline_create(_program)
			_sampler = _device.sampler_create(RDSamplerState.new())
			_input = _device.storage_buffer_create(bytes)
		if _size != size:
			if _target.is_valid():
				_device.free_rid(_target)
			var format := RDTextureFormat.new()
			format.width = size.x
			format.height = size.y
			format.format = RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT
			format.usage_bits = RenderingDevice.TEXTURE_USAGE_STORAGE_BIT
			_target = _device.texture_create(format, RDTextureView.new(), [])
			_size = size
		return _target.is_valid() and _pipeline.is_valid()

	static func _uniform(slot: int, kind: int, ids: Array) -> RDUniform:
		var value := RDUniform.new()
		value.binding = slot
		value.uniform_type = kind
		for id in ids:
			value.add_id(id)
		return value

	func _dispatch(buffers: RenderSceneBuffersRD, view: int, data: PackedFloat32Array) -> void:
		var bytes := data.to_byte_array()
		_device.buffer_update(_input, 0, bytes.size(), bytes)
		var uniforms: Array[RDUniform] = [
			_uniform(0, RenderingDevice.UNIFORM_TYPE_SAMPLER_WITH_TEXTURE, [_sampler, buffers.get_depth_layer(view)]),
			_uniform(1, RenderingDevice.UNIFORM_TYPE_IMAGE, [buffers.get_color_layer(view)]),
			_uniform(2, RenderingDevice.UNIFORM_TYPE_IMAGE, [_target]),
			_uniform(3, RenderingDevice.UNIFORM_TYPE_STORAGE_BUFFER, [_input])
		]
		var bindings := UniformSetCacheRD.get_cache(_program, 0, uniforms)
		var list := _device.compute_list_begin()
		_device.compute_list_bind_compute_pipeline(list, _pipeline)
		_device.compute_list_bind_uniform_set(list, bindings, 0)
		for index in range(2):
			var extent := _size if index == 0 else buffers.get_internal_size()
			var pass_bytes := PackedInt32Array([index,0,0,0]).to_byte_array()
			_device.compute_list_set_push_constant(list, pass_bytes, 16)
			_device.compute_list_dispatch(list, ceili(extent.x / 8.0), ceili(extent.y / 8.0), 1)
			if index == 0:
				_device.compute_list_add_barrier(list)
		_device.compute_list_end()
		_lock.lock()
		_dispatches += 1
		_lock.unlock()

	func _render_callback(_kind: int, render_data: RenderData) -> void:
		_lock.lock()
		var data := _snapshot.duplicate()
		var scale := _scale
		_lock.unlock()
		if data.is_empty() or scale <= 0:
			return
		var buffers := render_data.get_render_scene_buffers() as RenderSceneBuffersRD
		if buffers == null:
			return
		var size := Vector2i(Vector2(buffers.get_internal_size()) * scale).max(Vector2i.ONE)
		if not _prepare(size, data.size() * 4):
			return
		var scene := render_data.get_render_scene_data()
		var view := scene.get_cam_transform().affine_inverse()
		var camera := scene.get_cam_transform()
		data[32] = camera.basis.x.y
		data[33] = camera.basis.y.y
		data[34] = camera.basis.z.y
		data[35] = camera.origin.y - data[35]
		_transform(data, 36, Transform3D(view.basis, Vector3.ZERO))
		data[47] = (_frame + 0.5) / VOLUME_JITTER
		_frame = (_frame + 1) % VOLUME_JITTER
		for i in range(int(data[50])):
			_transform(data, 52 + i * 8, view)
		for eye in range(buffers.get_view_count()):
			var projection := scene.get_view_projection(eye)
			_matrix(data, 0, projection)
			_matrix(data, 16, projection.inverse())
			_dispatch(buffers, eye, data)

	static func _transform(data: PackedFloat32Array, index: int, transform: Transform3D) -> void:
		var p := transform * Vector3(data[index], data[index+1], data[index+2])
		data[index] = p.x
		data[index+1] = p.y
		data[index+2] = p.z

	static func _matrix(data: PackedFloat32Array, index: int, matrix: Projection) -> void:
		for col in range(4):
			for row in range(4):
				data[index + col * 4 + row] = matrix[col][row]

	func release() -> void:
		enabled = false
		publish(PackedFloat32Array(), 0)
		RenderingServer.call_on_render_thread(_free_resources)

	func _free_resources() -> void:
		if _device == null:
			return
		for rid in [_target, _input, _sampler, _program]:
			if rid.is_valid():
				_device.free_rid(rid)
		_device = null
