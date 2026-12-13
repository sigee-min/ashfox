#version 450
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
