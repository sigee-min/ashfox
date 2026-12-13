class WorldGrade extends CompositorEffect:
	const SOURCE := """// @ashfox:grade-source"""
	var camera: CameraPost
	var unity_gain := RID()
	var parameters: PackedByteArray
	var targets: Array[RID] = []
	var plan: GradePlan
	var shader := RID()
	var pipeline := RID()

	func _init(values: PackedByteArray) -> void:
		effect_callback_type = EFFECT_CALLBACK_TYPE_POST_TRANSPARENT
		access_resolved_color = true
		parameters = values

	func _render_callback(_type: int, data: RenderData) -> void:
		var rd := RenderingServer.get_rendering_device()
		var buffers := data.get_render_scene_buffers() as RenderSceneBuffersRD
		if buffers == null or rd == null:
			return
		if not shader.is_valid():
			var source := RDShaderSource.new()
			source.source_compute = SOURCE
			shader = rd.shader_create_from_spirv(rd.shader_compile_spirv_from_source(source))
			pipeline = rd.compute_pipeline_create(shader)
		_prepare(rd, buffers.get_internal_size())
		for view in buffers.get_view_count():
			var history := camera.lens_history(view) if camera != null else RID()
			if not history.is_valid():
				if not unity_gain.is_valid():
					unity_gain = rd.storage_buffer_create(16, PackedFloat32Array([0, 0, 1, 0]).to_byte_array())
				history = unity_gain
			_render_view(rd, buffers.get_color_layer(view), history)

	func _release(rd: RenderingDevice) -> void:
		for target in targets:
			rd.free_rid(target)
		targets.clear()

	func _prepare(rd: RenderingDevice, size: Vector2i) -> void:
		if plan != null and plan.sizes[0] == size:
			return
		_release(rd)
		plan = GradePlan.new(size, parameters)
		var format := RDTextureFormat.new()
		format.format = RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT
		format.usage_bits = RenderingDevice.TEXTURE_USAGE_STORAGE_BIT
		for extent in plan.sizes.slice(1):
			format.width = extent.x
			format.height = extent.y
			targets.append(rd.texture_create(format, RDTextureView.new(), []))

	static func _image(slot: int, texture: RID) -> RDUniform:
		var value := RDUniform.new()
		value.uniform_type = RenderingDevice.UNIFORM_TYPE_IMAGE
		value.binding = slot
		value.add_id(texture)
		return value

	func _render_view(rd: RenderingDevice, frame: RID, history: RID) -> void:
		var lens := RDUniform.new()
		lens.uniform_type = RenderingDevice.UNIFORM_TYPE_STORAGE_BUFFER
		lens.binding = 2
		lens.add_id(history)
		var images: Array[RID] = [frame]
		images.append_array(targets)
		var commands := rd.compute_list_begin()
		rd.compute_list_bind_compute_pipeline(commands, pipeline)
		for stage in plan.passes:
			var uniforms: Array[RDUniform] = [_image(0, images[stage.dst]), _image(1, images[stage.src]), lens]
			var bindings := UniformSetCacheRD.get_cache(shader, 0, uniforms)
			if stage != plan.passes[0]:
				rd.compute_list_add_barrier(commands)
			rd.compute_list_bind_uniform_set(commands, bindings, 0)
			rd.compute_list_set_push_constant(commands, stage.constants, stage.constants.size())
			rd.compute_list_dispatch(commands, stage.groups.x, stage.groups.y, 1)
		rd.compute_list_end()

	func _notification(what: int) -> void:
		if what == NOTIFICATION_PREDELETE and shader.is_valid():
			var rd := RenderingServer.get_rendering_device()
			_release(rd)
			rd.free_rid(shader)
			if unity_gain.is_valid():
				rd.free_rid(unity_gain)
