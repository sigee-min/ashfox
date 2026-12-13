class CameraPost:
	extends CompositorEffect

	var _rd: RenderingDevice
	var _shader: RID = RID()
	var _pipeline: RID = RID()
	var _linear: RID = RID()
	var _nearest: RID = RID()
	var _views: Dictionary = {}
	var _failed: bool = false

	func _init() -> void:
		effect_callback_type = EFFECT_CALLBACK_TYPE_POST_TRANSPARENT
		access_resolved_color = true
		access_resolved_depth = true

# @ashfox:camera_params

	func _prepare() -> bool:
		if _failed or _pipeline.is_valid():
			return _pipeline.is_valid()
		_rd = RenderingServer.get_rendering_device()
		if _rd == null:
			return false
		var source: RDShaderSource = RDShaderSource.new()
		source.source_compute = CAMERA_COMPUTE
		var code: RDShaderSPIRV = _rd.shader_compile_spirv_from_source(source)
		if not code.compile_error_compute.is_empty():
			push_error(code.compile_error_compute)
			_failed = true
			return false
		_shader = _rd.shader_create_from_spirv(code)
		if _shader.is_valid():
			_pipeline = _rd.compute_pipeline_create(_shader)
		if not _pipeline.is_valid():
			_failed = true
			return false
		var state: RDSamplerState = RDSamplerState.new()
		_nearest = _rd.sampler_create(state)
		state.min_filter = RenderingDevice.SAMPLER_FILTER_LINEAR
		state.mag_filter = RenderingDevice.SAMPLER_FILTER_LINEAR
		_linear = _rd.sampler_create(state)
		return true

	func _view(index: int, size: Vector2i, groups: int) -> Dictionary:
		if not _views.has(index):
			_views[index] = {"groups": -1, "history": RID(), "generation": -1, "size": Vector2i.ZERO, "fields": []}
		var view: Dictionary = _views[index]
		if view.groups != groups:
			if view.history.is_valid():
				_rd.free_rid(view.history)
			view.groups = groups
			view.history = _rd.storage_buffer_create(16 + groups * 8)
			view.generation = -1
		if view.size != size:
			for field in view.fields:
				_rd.free_rid(field)
			view.fields.clear()
			view.size = size
			var format: RDTextureFormat = RDTextureFormat.new()
			format.width = size.x
			format.height = size.y
			format.format = RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT
			format.usage_bits = RenderingDevice.TEXTURE_USAGE_STORAGE_BIT | RenderingDevice.TEXTURE_USAGE_SAMPLING_BIT
			for i in range(4):
				view.fields.append(_rd.texture_create(format, RDTextureView.new()))
		return view

	func _bind(uniforms: Array[RDUniform], kind: RenderingDevice.UniformType, ids: Array) -> void:
		var uniform: RDUniform = RDUniform.new()
		uniform.uniform_type = kind
		uniform.binding = uniforms.size()
		for id in ids:
			uniform.add_id(id)
		uniforms.append(uniform)

	# Render-thread only. WorldGrade borrows the history for the same view.
	func lens_history(index: int) -> RID:
		return _views[index].history if _views.has(index) else RID()

	func _bindings(buffers: RenderSceneBuffersRD, index: int, view: Dictionary, output: int) -> RID:
		var uniforms: Array[RDUniform] = []
		_bind(uniforms, RenderingDevice.UNIFORM_TYPE_IMAGE, [buffers.get_color_layer(index)])
		_bind(uniforms, RenderingDevice.UNIFORM_TYPE_SAMPLER_WITH_TEXTURE, [_nearest, buffers.get_depth_layer(index)])
		_bind(uniforms, RenderingDevice.UNIFORM_TYPE_STORAGE_BUFFER, [view.history])
		# Swap the two field pairs, so no sampled texture aliases a storage image.
		for i in range(2):
			_bind(uniforms, RenderingDevice.UNIFORM_TYPE_IMAGE, [view.fields[output + i]])
		for i in range(2):
			_bind(uniforms, RenderingDevice.UNIFORM_TYPE_SAMPLER_WITH_TEXTURE, [_linear, view.fields[2 - output + i]])
		return UniformSetCacheRD.get_cache(_shader, 0, uniforms)

	func _dispatch(list: int, params: PackedFloat32Array, stage: int, size: Vector2i) -> void:
		params[0] = stage
		var bytes: PackedByteArray = params.to_byte_array()
		_rd.compute_list_set_push_constant(list, bytes, bytes.size())
		_rd.compute_list_dispatch(list, ceili(size.x / 8.0), ceili(size.y / 8.0), 1)
		if stage != 4:
			_rd.compute_list_add_barrier(list)

	func _render_view(buffers: RenderSceneBuffersRD, index: int, params: PackedFloat32Array, generation: int, size: Vector2i) -> void:
		var small: Vector2i = Vector2i(Vector2(size) * params[11]).max(Vector2i.ONE)
		var meter: Vector2i = Vector2i(Vector2(size) * params[10]).max(Vector2i.ONE)
		var groups: int = ceili(meter.x * meter.y / 64.0) if params[3] > 0 else 0
		var view: Dictionary = _view(index, small, groups)
		params[2] = _history_reset(view, generation)
		params[19] = float(view.get("tracking", false))
		view.tracking = params[16] >= 0 and params[11] > 0
		var bindings: RID = _bindings(buffers, index, view, 0)
		var gather: RID = _bindings(buffers, index, view, 2) if params[11] > 0 else RID()
		var list: int = _rd.compute_list_begin()
		_rd.compute_list_bind_compute_pipeline(list, _pipeline)
		_rd.compute_list_bind_uniform_set(list, bindings, 0)
		_dispatch(list, params, 0, Vector2i.ONE)
		if params[11] > 0:
			_dispatch(list, params, 1, small)
			_rd.compute_list_bind_uniform_set(list, gather, 0)
			_dispatch(list, params, 2, small)
			_rd.compute_list_bind_uniform_set(list, bindings, 0)
		if params[3] > 0:
			_dispatch(list, params, 3, Vector2i(groups * 8, 8))
			_dispatch(list, params, 5, Vector2i.ONE)
		_dispatch(list, params, 4, size)
		_rd.compute_list_end()

	func _render_callback(kind: int, data: RenderData) -> void:
		if kind != EFFECT_CALLBACK_TYPE_POST_TRANSPARENT:
			return
		_lock.lock()
		var params: PackedFloat32Array = _params.duplicate()
		var generation: int = _configured_generation
		_lock.unlock()
		var buffers: RenderSceneBuffersRD = data.get_render_scene_buffers() as RenderSceneBuffersRD
		if params.is_empty() or buffers == null or not _prepare():
			return
		var size: Vector2i = buffers.get_internal_size()
		if size.x < 1 or size.y < 1:
			return
		var projection: Projection = data.get_render_scene_data().get_cam_projection()
		params[18] = absf(projection.y.y) * 0.024 * 0.5
		for index in range(buffers.get_view_count()):
			_render_view(buffers, index, params.duplicate(), generation, size)

	# Explicit native acceptance readback only. Never stall the normal frame path.
	func read_lens_state(callback: Callable) -> void:
		RenderingServer.call_on_render_thread(func():
			if _views.has(0):
				var values: PackedFloat32Array = _rd.buffer_get_data(_views[0].history, 0, 16).to_float32_array()
				callback.call_deferred(values)
		)

	func dispose() -> void:
		enabled = false
		_lock.lock()
		_params.clear()
		_lock.unlock()
		RenderingServer.call_on_render_thread(_release)

	func _release() -> void:
		for view in _views.values():
			for field in view.fields:
				_rd.free_rid(field)
			_rd.free_rid(view.history)
		_views.clear()
		for id in [_linear, _nearest, _shader]:
			if id.is_valid():
				_rd.free_rid(id)
