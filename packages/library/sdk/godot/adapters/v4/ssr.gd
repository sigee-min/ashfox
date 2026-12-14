class WaterSsr extends CompositorEffect:
	var tier: Dictionary
	var rd: RenderingDevice
	var shader: RID
	var pipeline: RID
	var sampler: RID
	var hierarchy: RID
	var reflection: RID
	var inverse_buffers: Array[RID] = []
	var plan: SsrPlan
	var receiver: RID
	var raster: RID
	var frame: RID
	var repeat_sampler: RID
	var neutral_ripple: RID
	var surfaces: Dictionary = {}
	var clock: Vector3

	func sync(visible: Array[WaterSurface], time: Vector3) -> void:
		clock = time
		var current: Dictionary = {}
		for entry in visible:
			current[entry] = surfaces.get(entry, RID())
		for entry in surfaces:
			if not current.has(entry) and surfaces[entry].is_valid():
				rd.free_rid(surfaces[entry])
		surfaces = current

	func _init() -> void:
		effect_callback_type = EFFECT_CALLBACK_TYPE_POST_TRANSPARENT
		access_resolved_color = true
		access_resolved_depth = true
		needs_normal_roughness = true

	func _prepare() -> void:
		rd = RenderingServer.get_rendering_device()
		if rd == null:
			return
		var source: RDShaderSource = RDShaderSource.new()
		source.source_vertex = SSR_RECEIVER.replace("#version 450", "#version 450\n#define VERTEX_STAGE")
		source.source_fragment = SSR_RECEIVER
		var stages: RDShaderSPIRV = rd.shader_compile_spirv_from_source(source)
		if not (stages.compile_error_vertex + stages.compile_error_fragment).is_empty():
			push_error(stages.compile_error_vertex + stages.compile_error_fragment)
			return
		source = RDShaderSource.new()
		source.source_compute = SSR_SHADER
		var spirv: RDShaderSPIRV = rd.shader_compile_spirv_from_source(source)
		if not spirv.compile_error_compute.is_empty():
			push_error(spirv.compile_error_compute)
			return
		receiver = rd.shader_create_from_spirv(stages)
		var state: RDSamplerState = RDSamplerState.new()
		state.repeat_u = RenderingDevice.SAMPLER_REPEAT_MODE_REPEAT
		state.repeat_v = RenderingDevice.SAMPLER_REPEAT_MODE_REPEAT
		state.mag_filter = RenderingDevice.SAMPLER_FILTER_LINEAR
		state.min_filter = RenderingDevice.SAMPLER_FILTER_LINEAR
		repeat_sampler = rd.sampler_create(state)
		shader = rd.shader_create_from_spirv(spirv)
		pipeline = rd.compute_pipeline_create(shader)
		sampler = rd.sampler_create(RDSamplerState.new())

	func _texture(size: Vector2i, format: RenderingDevice.DataFormat) -> RID:
		var spec: RDTextureFormat = RDTextureFormat.new()
		spec.width = size.x
		spec.height = size.y
		spec.format = format
		spec.usage_bits = RenderingDevice.TEXTURE_USAGE_STORAGE_BIT
		return rd.texture_create(spec, RDTextureView.new())

	func _release_targets() -> void:
		for buffer in inverse_buffers:
			rd.free_rid(buffer)
		inverse_buffers.clear()
		if frame.is_valid():
			rd.free_rid(frame)
			frame = RID()
		if hierarchy.is_valid():
			rd.free_rid(hierarchy)
			hierarchy = RID()
		if reflection.is_valid():
			rd.free_rid(reflection)
			reflection = RID()
		plan = null

	func _notification(what: int) -> void:
		if what == NOTIFICATION_PREDELETE:
			release()

	func release() -> void:
		if rd == null:
			return
		_release_targets()
		sync([], Vector3.ZERO)
		# Free dependent pipelines before the shaders that own them.
		if raster.is_valid():
			rd.free_rid(raster)
			raster = RID()
		if pipeline.is_valid():
			rd.free_rid(pipeline)
			pipeline = RID()
		if receiver.is_valid():
			rd.free_rid(receiver)
			receiver = RID()
		if repeat_sampler.is_valid():
			rd.free_rid(repeat_sampler)
			repeat_sampler = RID()
		if neutral_ripple.is_valid():
			rd.free_rid(neutral_ripple)
			neutral_ripple = RID()
		if sampler.is_valid():
			rd.free_rid(sampler)
			sampler = RID()
		if shader.is_valid():
			rd.free_rid(shader)
			shader = RID()
		rd = null

	# An enabled map can lose its RD backing between snapshot and draw.
	# Exact half-float 0.5 in both channels decodes to a flat ripple normal.
	func _neutral_ripple() -> RID:
		if not neutral_ripple.is_valid():
			var spec := RDTextureFormat.new()
			spec.width = 1
			spec.height = 1
			spec.format = RenderingDevice.DATA_FORMAT_R16G16_SFLOAT
			spec.usage_bits = RenderingDevice.TEXTURE_USAGE_SAMPLING_BIT
			var pixels := PackedByteArray()
			pixels.resize(4)
			pixels.encode_half(0, 0.5)
			pixels.encode_half(2, 0.5)
			neutral_ripple = rd.texture_create(spec, RDTextureView.new(), [pixels])
		return neutral_ripple

	func _bindings(program: RID, ids: Array[RID]) -> RID:
		if not program.is_valid() or not sampler.is_valid():
			return RID()
		var uniforms: Array[RDUniform] = []
		for i in range(ids.size()):
			if not ids[i].is_valid():
				return RID()
			var u: RDUniform = RDUniform.new()
			u.binding = i
			u.uniform_type = RenderingDevice.UNIFORM_TYPE_IMAGE
			if i == 1 or i == 2:
				u.uniform_type = RenderingDevice.UNIFORM_TYPE_SAMPLER_WITH_TEXTURE
				# Missing ripples reuse binding 1's depth texture and nearest sampler.
				var has_ripple: bool = program == receiver and i == 2 and ids[i] != ids[1]
				if has_ripple and not repeat_sampler.is_valid():
					return RID()
				u.add_id(repeat_sampler if has_ripple else sampler)
			elif i == 0 and program == receiver:
				u.uniform_type = RenderingDevice.UNIFORM_TYPE_STORAGE_BUFFER
			elif i == 5:
				u.uniform_type = RenderingDevice.UNIFORM_TYPE_UNIFORM_BUFFER
			u.add_id(ids[i])
			uniforms.append(u)
		return UniformSetCacheRD.get_cache(program, 0, uniforms)

	func _draw_water(depth: RID, normals: RID, camera: PackedByteArray) -> void:
		if surfaces.is_empty():
			return
		var sets: Array[RID] = []
		for entry: WaterSurface in surfaces:
			if not surfaces[entry].is_valid():
				surfaces[entry] = rd.storage_buffer_create(entry.geometry.size(), entry.geometry)
			var ripple: RID = RenderingServer.texture_get_rd_texture(entry.ripple.get_rid()) if entry.ripple != null else depth
			if not ripple.is_valid():
				ripple = _neutral_ripple()
			var bindings := _bindings(receiver, [surfaces[entry], depth, ripple, normals])
			if not bindings.is_valid():
				return
			sets.append(bindings)
		var list: int = rd.draw_list_begin(frame)
		rd.draw_list_bind_render_pipeline(list, raster)
		rd.draw_list_set_push_constant(list, camera, camera.size())
		var index: int = 0
		for entry: WaterSurface in surfaces:
			rd.draw_list_bind_uniform_set(list, sets[index], 0)
			rd.draw_list_draw(list, false, 1, entry.count)
			index += 1
		rd.draw_list_end()

	# Separate buffers keep queued views independent when RD batches uploads.
	func _inverse_buffer(view: int, projection: Projection) -> RID:
		var bytes := plan.inverse_projection(projection)
		if view == inverse_buffers.size():
			inverse_buffers.append(rd.uniform_buffer_create(bytes.size(), bytes))
		else:
			rd.buffer_update(inverse_buffers[view], 0, bytes.size(), bytes)
		return inverse_buffers[view]

	func _render_callback(_type: int, data: RenderData) -> void:
		var buffers: RenderSceneBuffersRD = data.get_render_scene_buffers() as RenderSceneBuffersRD
		if buffers == null or not buffers.has_texture("forward_clustered", "normal_roughness"):
			return
		var size: Vector2i = buffers.get_internal_size()
		if size.x <= 0 or size.y <= 0:
			return
		if rd == null:
			_prepare()
		if not shader.is_valid():
			return
		if plan == null or plan.sizes.back() != size:
			_release_targets()
			plan = SsrPlan.new(size, tier)
			frame = rd.framebuffer_create_empty(size)
			if not raster.is_valid():
				raster = rd.render_pipeline_create(
					receiver, rd.framebuffer_get_format(frame), RenderingDevice.INVALID_ID,
					RenderingDevice.RENDER_PRIMITIVE_TRIANGLES, RDPipelineRasterizationState.new(),
					RDPipelineMultisampleState.new(), RDPipelineDepthStencilState.new(), RDPipelineColorBlendState.new()
				)
			hierarchy = _texture(plan.atlas, RenderingDevice.DATA_FORMAT_R32_SFLOAT)
			reflection = _texture(plan.trace, RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT)
		var scene: RenderSceneData = data.get_render_scene_data()
		var up: Vector3 = scene.get_cam_transform().basis.inverse() * Vector3.UP
		for view in range(buffers.get_view_count()):
			var normals: RID = buffers.get_texture_slice("forward_clustered", "normal_roughness", view, 0, 1, 1)
			var depth: RID = buffers.get_depth_layer(view)
			var camera: Transform3D = scene.get_cam_transform().translated_local(scene.get_view_eye_offset(view))
			var projection := scene.get_view_projection(view)
			var inverse_buffer := _inverse_buffer(view, projection)
			_draw_water(depth, normals, plan.receiver_camera(projection, camera, clock))
			var bindings: RID = _bindings(shader, [buffers.get_color_layer(view), depth, normals, hierarchy, reflection, inverse_buffer])
			if not bindings.is_valid():
				continue
			var params: PackedByteArray = plan.parameters(projection, up)
			var list: int = rd.compute_list_begin()
			rd.compute_list_bind_compute_pipeline(list, pipeline)
			rd.compute_list_bind_uniform_set(list, bindings, 0)
			for stage in range(plan.sizes.size()):
				var extent: Vector2i = plan.sizes[stage]
				SsrPlan.set_stage(params, stage)
				rd.compute_list_set_push_constant(list, params, params.size())
				rd.compute_list_dispatch(list, (extent.x + 7) >> 3, (extent.y + 7) >> 3, 1)
				rd.compute_list_add_barrier(list)
			rd.compute_list_end()
