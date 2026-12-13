class WaterSsr extends CompositorEffect:
	var tier: Dictionary
	var rd: RenderingDevice
	var shader: RID
	var pipeline: RID
	var sampler: RID
	var hierarchy: RID
	var reflection: RID
	var plan: SsrPlan

	func _init() -> void:
		effect_callback_type = EFFECT_CALLBACK_TYPE_POST_TRANSPARENT
		access_resolved_color = true
		access_resolved_depth = true
		needs_normal_roughness = true

	func _prepare() -> void:
		rd = RenderingServer.get_rendering_device()
		var source := RDShaderSource.new()
		source.source_compute = SSR_SHADER
		var spirv := rd.shader_compile_spirv_from_source(source)
		if not spirv.compile_error_compute.is_empty():
			push_error(spirv.compile_error_compute)
			return
		shader = rd.shader_create_from_spirv(spirv)
		pipeline = rd.compute_pipeline_create(shader)
		sampler = rd.sampler_create(RDSamplerState.new())

	func _texture(size: Vector2i, format: RenderingDevice.DataFormat) -> RID:
		var spec := RDTextureFormat.new()
		spec.width = size.x
		spec.height = size.y
		spec.format = format
		spec.usage_bits = RenderingDevice.TEXTURE_USAGE_STORAGE_BIT
		return rd.texture_create(spec, RDTextureView.new())

	func _release_targets() -> void:
		if hierarchy.is_valid():
			rd.free_rid(hierarchy)
			rd.free_rid(reflection)
			hierarchy = RID()
			reflection = RID()

	func release() -> void:
		_release_targets()
		if shader.is_valid():
			rd.free_rid(sampler)
			rd.free_rid(shader)
			shader = RID()

	func _bindings(buffers: RenderSceneBuffersRD, view: int) -> RID:
		var normals := buffers.get_texture_slice("forward_clustered", "normal_roughness", view, 0, 1, 1)
		var ids := [buffers.get_color_layer(view), buffers.get_depth_layer(view), normals, hierarchy, reflection]
		var uniforms: Array[RDUniform] = []
		for i in range(ids.size()):
			var u := RDUniform.new()
			u.binding = i
			u.uniform_type = RenderingDevice.UNIFORM_TYPE_IMAGE
			if i == 1 or i == 2:
				u.uniform_type = RenderingDevice.UNIFORM_TYPE_SAMPLER_WITH_TEXTURE
				u.add_id(sampler)
			u.add_id(ids[i])
			uniforms.append(u)
		return UniformSetCacheRD.get_cache(shader, 0, uniforms)

	func _render_callback(_type: int, data: RenderData) -> void:
		var buffers := data.get_render_scene_buffers() as RenderSceneBuffersRD
		if buffers == null or not buffers.has_texture("forward_clustered", "normal_roughness"):
			return
		var size := buffers.get_internal_size()
		if size.x <= 0 or size.y <= 0:
			return
		if rd == null:
			_prepare()
		if not shader.is_valid():
			return
		if plan == null or plan.sizes.back() != size:
			_release_targets()
			plan = SsrPlan.new(size, tier)
			hierarchy = _texture(plan.atlas, RenderingDevice.DATA_FORMAT_R32_SFLOAT)
			reflection = _texture(plan.trace, RenderingDevice.DATA_FORMAT_R16G16B16A16_SFLOAT)
		var scene := data.get_render_scene_data()
		var up := scene.get_cam_transform().basis.inverse() * Vector3.UP
		for view in range(buffers.get_view_count()):
			var bindings := _bindings(buffers, view)
			var params := plan.parameters(scene.get_view_projection(view), up)
			var list := rd.compute_list_begin()
			rd.compute_list_bind_compute_pipeline(list, pipeline)
			rd.compute_list_bind_uniform_set(list, bindings, 0)
			for stage in range(plan.sizes.size()):
				var extent := plan.sizes[stage]
				params.encode_s32(80, stage)
				rd.compute_list_set_push_constant(list, params, params.size())
				rd.compute_list_dispatch(list, (extent.x + 7) >> 3, (extent.y + 7) >> 3, 1)
				rd.compute_list_add_barrier(list)
			rd.compute_list_end()
