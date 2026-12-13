class CameraPost:
	extends CompositorEffect

	var _rd: RenderingDevice
	var _shader := RID()
	var _pipeline := RID()
	var _linear := RID()
	var _nearest := RID()
	var _views := {}
	var _lock := Mutex.new()
	var _params := PackedFloat32Array()
	var _generation := 0
	var _failed := false

	func _init() -> void:
		effect_callback_type = EFFECT_CALLBACK_TYPE_POST_TRANSPARENT
		access_resolved_color = true
		access_resolved_depth = true

	func reset_history() -> void:
		_lock.lock()
		_generation += 1
		_lock.unlock()

	func configure(intent: Dictionary, tier: Dictionary, uv: Vector2, dt: float, camera: Camera3D) -> void:
		var e: Dictionary = intent.exposure
		var scale: float = tier.dofScale if intent.maxCocPx > 0 else 0.0
		_lock.lock()
		_params = PackedFloat32Array([
			0, dt, _generation, float(e.mode == "auto"),
			e.targetEv, e.minEv, e.maxEv, float(e.metering == "center_weighted"),
			e.brightenEvPerSec, e.darkenEvPerSec, tier.exposureMeterScale, scale,
			tier.dofTaps, intent.maxCocPx, intent.aperture, intent.distance,
			uv.x, uv.y, 0, 0, camera.near, camera.far, 0, 0
		])
		_lock.unlock()

	func _prepare() -> bool:
		if _failed or _pipeline.is_valid():
			return _pipeline.is_valid()
		_rd = RenderingServer.get_rendering_device()
		if _rd == null:
			return false
		var source := RDShaderSource.new()
		source.source_compute = CAMERA_COMPUTE
		var code := _rd.shader_compile_spirv_from_source(source)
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
		var state := RDSamplerState.new()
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
			var format := RDTextureFormat.new()
			format.width = size.x
			format.height = size.y
			format.format = RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT
			format.usage_bits = RenderingDevice.TEXTURE_USAGE_STORAGE_BIT | RenderingDevice.TEXTURE_USAGE_SAMPLING_BIT
			for i in range(4):
				view.fields.append(_rd.texture_create(format, RDTextureView.new()))
		return view

	func _bind(uniforms: Array[RDUniform], kind: RenderingDevice.UniformType, ids: Array) -> void:
		var uniform := RDUniform.new()
		uniform.uniform_type = kind
		uniform.binding = uniforms.size()
		for id in ids:
			uniform.add_id(id)
		uniforms.append(uniform)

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
		var bytes := params.to_byte_array()
		_rd.compute_list_set_push_constant(list, bytes, bytes.size())
		_rd.compute_list_dispatch(list, ceili(size.x / 8.0), ceili(size.y / 8.0), 1)
		if stage != 4:
			_rd.compute_list_add_barrier(list)

	func _render_view(buffers: RenderSceneBuffersRD, index: int, params: PackedFloat32Array, size: Vector2i) -> void:
		var small := Vector2i(Vector2(size) * params[11]).max(Vector2i.ONE)
		var meter := Vector2i(Vector2(size) * params[10]).max(Vector2i.ONE)
		var groups := ceili(meter.x * meter.y / 64.0) if params[3] > 0 else 0
		var view := _view(index, small, groups)
		var generation := params[2]
		params[2] = float(view.generation != generation)
		view.generation = generation
		var bindings := _bindings(buffers, index, view, 0)
		var gather := _bindings(buffers, index, view, 2) if params[11] > 0 else RID()
		var list := _rd.compute_list_begin()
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
		var params := _params.duplicate()
		_lock.unlock()
		var buffers := data.get_render_scene_buffers() as RenderSceneBuffersRD
		if params.is_empty() or buffers == null or not _prepare():
			return
		var size := buffers.get_internal_size()
		if size.x < 1 or size.y < 1:
			return
		var projection := data.get_render_scene_data().get_cam_projection()
		params[18] = absf(projection.y.y) * 0.024 * 0.5
		for index in range(buffers.get_view_count()):
			_render_view(buffers, index, params.duplicate(), size)

	# Explicit native acceptance readback only. Never stall the normal frame path.
	func read_lens_state(callback: Callable) -> void:
		RenderingServer.call_on_render_thread(func():
			if _views.has(0):
				var values := _rd.buffer_get_data(_views[0].history, 0, 16).to_float32_array()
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
