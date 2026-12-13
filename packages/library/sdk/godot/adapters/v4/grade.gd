class WorldGrade extends CompositorEffect:
	const SOURCE := """// @ashfox:grade-source"""
	var parameters: PackedByteArray
	var targets: Array[RID] = []
	var sizes: Array[Vector2i] = []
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
			_render_view(rd, buffers.get_color_layer(view))

	func _release(rd: RenderingDevice) -> void:
		for target in targets:
			rd.free_rid(target)
		targets.clear()
		sizes.clear()

	func _prepare(rd: RenderingDevice, size: Vector2i) -> void:
		if not sizes.is_empty() and sizes[0] == size:
			return
		_release(rd)
		sizes.append(size)
		var values := parameters.to_float32_array()
		var levels := int(values[11]) if values[10] > 0 else 0
		var format := RDTextureFormat.new()
		format.format = RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT
		format.usage_bits = RenderingDevice.TEXTURE_USAGE_STORAGE_BIT
		for level in levels:
			size = Vector2i(Vector2(size) * 0.5).max(Vector2i.ONE)
			sizes.append(size)
			format.width = size.x
			format.height = size.y
			targets.append(rd.texture_create(format, RDTextureView.new(), []))

	static func _image(slot: int, texture: RID) -> RDUniform:
		var value := RDUniform.new()
		value.uniform_type = RenderingDevice.UNIFORM_TYPE_IMAGE
		value.binding = slot
		value.add_id(texture)
		return value

	func _render_view(rd: RenderingDevice, frame: RID) -> void:
		var images: Array[RID] = [frame]
		images.append_array(targets)
		var levels := targets.size()
		var values := parameters.to_float32_array()
		values[10] = values[10] / levels if levels > 0 else 0.0
		var commands := rd.compute_list_begin()
		rd.compute_list_bind_compute_pipeline(commands, pipeline)
		# Downsample, accumulate back up, then grade the full-resolution frame.
		for step in maxi(1, 2 * levels):
			var down := step < levels
			var dst := step + 1 if down else 2 * levels - step - 1
			dst = maxi(dst, 0)
			var src := dst - 1 if down else mini(dst + 1, levels)
			var uniforms: Array[RDUniform] = [_image(0, images[dst]), _image(1, images[src])]
			var bindings := UniformSetCacheRD.get_cache(shader, 0, uniforms)
			values[11] = dst if down else -dst
			var bytes := values.to_byte_array()
			if step > 0:
				rd.compute_list_add_barrier(commands)
			rd.compute_list_bind_uniform_set(commands, bindings, 0)
			rd.compute_list_set_push_constant(commands, bytes, bytes.size())
			var size := sizes[dst]
			rd.compute_list_dispatch(commands, ceili(size.x / 8.0), ceili(size.y / 8.0), 1)
		rd.compute_list_end()

	func _notification(what: int) -> void:
		if what == NOTIFICATION_PREDELETE and shader.is_valid():
			var rd := RenderingServer.get_rendering_device()
			_release(rd)
			rd.free_rid(shader)
