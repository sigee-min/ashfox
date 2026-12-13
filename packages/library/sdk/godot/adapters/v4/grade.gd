class WorldGrade extends CompositorEffect:
	const SOURCE := """#version 450
layout(local_size_x=8, local_size_y=8) in;
layout(rgba16f, set=0, binding=0) uniform image2D frame;
layout(push_constant, std430) uniform Params { vec4 cool; vec4 warm; vec4 exposure; } params;
// @ashfox:grade
void main() {
	ivec2 p = ivec2(gl_GlobalInvocationID.xy);
	if (any(greaterThanEqual(p,imageSize(frame)))) return;
	vec4 src = imageLoad(frame,p);
	vec3 c = displayLinear(src.rgb,params.cool.rgb,params.warm.rgb,params.warm.a,params.cool.a,params.exposure.x);
	imageStore(frame,p,vec4(c,src.a));
}
"""
	var parameters: PackedByteArray
	var shader := RID()
	var pipeline := RID()

	func _init(grade: Dictionary, ev: float) -> void:
		effect_callback_type = EFFECT_CALLBACK_TYPE_POST_TRANSPARENT
		access_resolved_color = true
		var cool: Array = grade.coolRgb
		var warm: Array = grade.warmRgb
		parameters = PackedFloat32Array([
			cool[0], cool[1], cool[2], grade.contrast,
			warm[0], warm[1], warm[2], grade.saturation,
			ev, 0, 0, 0
		]).to_byte_array()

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
		var size := buffers.get_internal_size()
		for view in buffers.get_view_count():
			var color := RDUniform.new()
			color.uniform_type = RenderingDevice.UNIFORM_TYPE_IMAGE
			color.binding = 0
			color.add_id(buffers.get_color_layer(view))
			var bindings := UniformSetCacheRD.get_cache(shader, 0, [color])
			var commands := rd.compute_list_begin()
			rd.compute_list_bind_compute_pipeline(commands, pipeline)
			rd.compute_list_bind_uniform_set(commands, bindings, 0)
			rd.compute_list_set_push_constant(commands, parameters, parameters.size())
			rd.compute_list_dispatch(commands, ceili(size.x / 8.0), ceili(size.y / 8.0), 1)
			rd.compute_list_end()

	func _notification(what: int) -> void:
		if what == NOTIFICATION_PREDELETE and shader.is_valid():
			RenderingServer.get_rendering_device().free_rid(shader)
