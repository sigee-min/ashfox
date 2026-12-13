// _LIGHT_ST.xy is raw. Decode before interpolation, preserving .zw for face extents.
uniform vec3 block_light_rgb : source_color;
uniform float block_light_gain;
uniform float stage_light_scale;
varying vec4 baked_light;

vec4 ashfoxBake(vec4 light_st) {
	int packed_tint = int(light_st.x);
	int mask = (1 << TINT_BITS) - 1;
	vec3 indices = vec3(float(packed_tint & mask), float((packed_tint >> TINT_BITS) & mask),
		float((packed_tint >> (2 * TINT_BITS)) & mask));
	return vec4(min(indices, vec3(TINT_MAX)) * TINT_STEP, clamp(light_st.y / BLOCK_MAX, 0.0, 1.0));
}

varying float sun_transmission;
uniform vec4 point_sources[MAX_SHADOW_LIGHTS];
// Each face has a fixed sampler index even on renderers without nonuniform indexing.
uniform sampler2D point_faces[MAX_SHADOW_FACES] : source_color, filter_nearest, repeat_disable;

float face_visibility(int index, vec2 uv, float dist) {
	vec3 encoded = vec3(0.0);
	// @face-samples
	float nearest = round(encoded.r * 255.0) + encoded.g;
	return encoded.b < 0.5 || dist <= nearest + 0.025 ? 1.0 : 0.0;
}

// The pool reserves one float32 step per ready cube above the default
// omni specular amount. Other lights retain their native specular response.
int point_slot(float amount) {
	int slot = floatBitsToInt(amount) - floatBitsToInt(1.0) - 1;
	return slot >= 0 && slot < MAX_SHADOW_LIGHTS ? slot : -1;
}

float point_visibility(vec3 world_pos, int slot) {
	if (slot < 0) return 1.0;
	vec4 source = point_sources[slot];
	vec3 d = world_pos - source.xyz;
	float dist = length(d);
	if (source.w <= 0.0 || dist <= 0.0) return 1.0;
	vec3 a = abs(d);
	int face;
	vec2 uv;
	if (a.x >= a.y && a.x >= a.z) {
		face = d.x > 0.0 ? 0 : 1;
		uv = vec2(sign(d.x) * d.z, -d.y) / a.x;
	} else if (a.y >= a.z) {
		face = d.y > 0.0 ? 2 : 3;
		uv = vec2(-sign(d.y) * d.x, d.z) / a.y;
	} else {
		face = d.z > 0.0 ? 4 : 5;
		uv = vec2(-sign(d.z) * d.x, -d.y) / a.z;
	}
	return mix(1.0, face_visibility(slot * CUBE_FACES + face, uv * 0.5 + 0.5, dist), source.w);
}
