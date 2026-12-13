#version 450
layout(local_size_x=8, local_size_y=8) in;
layout(rgba16f, set=0, binding=0) uniform image2D frame;
layout(rgba16f, set=0, binding=1) readonly uniform image2D source;
layout(set=0,binding=2,std430) readonly buffer Lens { float ev; float focus; float gain; } lens;
layout(push_constant, std430) uniform Params { vec4 cool; vec4 warm; vec4 post; } params;
// @ashfox:grade

vec3 downsample(ivec2 p) {
	ivec2 begin = p * imageSize(source) / imageSize(frame);
	ivec2 end = (p + 1) * imageSize(source) / imageSize(frame);
	vec3 sum = vec3(0.0);
	for (int y = begin.y; y < end.y; ++y) {
		for (int x = begin.x; x < end.x; ++x) {
			vec3 hdr = imageLoad(source, ivec2(x,y)).rgb;
			sum += params.post.w == 1.0 ? extractBloom(hdr, params.post.y) : hdr;
		}
	}
	ivec2 extent = end - begin;
	return sum / float(extent.x * extent.y);
}

vec3 tap(ivec2 p) {
	return imageLoad(source, clamp(p, ivec2(0), imageSize(source) - 1)).rgb;
}

vec3 upsample(ivec2 p) {
	vec2 uv = (vec2(p) + 0.5) * vec2(imageSize(source)) / vec2(imageSize(frame)) - 0.5;
	ivec2 q = ivec2(floor(uv));
	vec2 t = fract(uv);
	return mix(mix(tap(q), tap(q + ivec2(1,0)), t.x),
		mix(tap(q + ivec2(0,1)), tap(q + ivec2(1,1)), t.x), t.y);
}

void main() {
	ivec2 p = ivec2(gl_GlobalInvocationID.xy);
	if (any(greaterThanEqual(p,imageSize(frame)))) return;
	if (params.post.w > 0.0) {
		imageStore(frame,p,vec4(downsample(p),0.0));
		return;
	}
	vec4 src = imageLoad(frame,p);
	if (params.post.w < 0.0) {
		imageStore(frame,p,vec4(src.rgb + upsample(p),0.0));
		return;
	}
	vec3 hdr = src.rgb;
	if (params.post.z > 0.0) hdr += params.post.z * upsample(p);
	vec3 c = displayLinear(hdr,params.cool.rgb,params.warm.rgb,params.warm.a,params.cool.a,params.post.x + log2(lens.gain));
	imageStore(frame,p,vec4(c,src.a));
}
