class AmbientVolume extends CompositorEffect:
	var _device: RenderingDevice
	var _program := RID()
	var _pipeline := RID()
	var _sampler := RID()
	var _input := RID()
	var _target := RID()
	var _size := Vector2i.ZERO
	var _failed := false

# @ashfox:volume-frame

	static func has_light(data: PackedFloat32Array) -> bool:
		# The packed header ends with settings. Read sun_power.w and settings.z.
		return data.size() >= 52 and (data[43] > 0.0 or int(data[50]) > 0)

	func _init() -> void:
		effect_callback_type = EFFECT_CALLBACK_TYPE_PRE_TRANSPARENT
		access_resolved_depth = true
		access_resolved_color = true

	func _prepare(size: Vector2i, bytes: int) -> bool:
		if _failed:
			return false
		if _device == null:
			_device = RenderingServer.get_rendering_device()
			if _device == null:
				return false
		if not _program.is_valid():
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

	func _dispatch(buffers: RenderSceneBuffersRD, view: int, data: PackedFloat32Array, internal: Vector2i) -> void:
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
			var extent := _size if index == 0 else internal
			var pass_bytes := PackedInt32Array([index,0,0,0]).to_byte_array()
			_device.compute_list_set_push_constant(list, pass_bytes, 16)
			_device.compute_list_dispatch(list, ceili(extent.x / 8.0), ceili(extent.y / 8.0), 1)
			if index == 0:
				_device.compute_list_add_barrier(list)
		_device.compute_list_end()
		_record_dispatch()

	func _render_callback(_kind: int, render_data: RenderData) -> void:
		_lock.lock()
		var world := _snapshot
		var scale := _scale
		_lock.unlock()
		if scale <= 0 or not has_light(world):
			return
		var buffers := render_data.get_render_scene_buffers() as RenderSceneBuffersRD
		if buffers == null:
			return
		var internal := buffers.get_internal_size()
		if internal.x < 1 or internal.y < 1:
			return
		var scene := render_data.get_render_scene_data()
		if scene == null:
			return
		var size := Vector2i(Vector2(internal) * scale).max(Vector2i.ONE)
		if not _prepare(size, world.size() * 4):
			return
		var jitter := _next_jitter()
		for eye in range(buffers.get_view_count()):
			var data := world.duplicate()
			var camera := scene.get_cam_transform().translated_local(scene.get_view_eye_offset(eye))
			_apply_view(data, camera, jitter)
			_apply_projection(data, scene.get_view_projection(eye))
			_dispatch(buffers, eye, data, internal)

	func _notification(what: int) -> void:
		if what == NOTIFICATION_PREDELETE:
			_free_resources()

	func suspend() -> void:
		# A queued callback must not reuse the last lit frame.
		_lock.lock()
		_snapshot = PackedFloat32Array()
		_scale = 0.0
		_lock.unlock()
		enabled = false

	func release() -> void:
		suspend()
		RenderingServer.call_on_render_thread(_free_resources)

	func _free_resources() -> void:
		if _device != null:
			for rid in [_target, _input, _sampler, _pipeline, _program]:
				if rid.is_valid():
					_device.free_rid(rid)
		_target = RID()
		_input = RID()
		_sampler = RID()
		_pipeline = RID()
		_program = RID()
		_size = Vector2i.ZERO
		_device = null
		_failed = false
