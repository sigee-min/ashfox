shader_type spatial;
// Ashfox GPU-instanced Bone Animation Texture (BAT) crowd skinning shader.
// @ashfox:crowd-base-start
uniform sampler2D u_bat_tex : filter_nearest, repeat_disable;
uniform sampler2D u_albedo_tex : source_color, filter_nearest;
uniform vec4 u_albedo_color : source_color = vec4(1.0);
uniform vec3 u_bat_norm_scale = vec3(1.0, 1.0, 1.0);
uniform float u_alpha_cutoff = 0.5;
uniform bool u_has_albedo = false;
uniform float u_bat_time = 0.0;
vec4 _bat_texel(int bone, int off, int row) {
	return texelFetch(u_bat_tex, ivec2(bone * 3 + off, row), 0);
}
void _bat_accum(int bone, float w, int r0, int r1, float f, vec4 p4, vec3 n3, inout vec3 ap, inout vec3 an) {
	if (w <= 0.0) return;
	vec4 c0 = mix(_bat_texel(bone, 0, r0), _bat_texel(bone, 0, r1), f);
	vec4 c1 = mix(_bat_texel(bone, 1, r0), _bat_texel(bone, 1, r1), f);
	vec4 c2 = mix(_bat_texel(bone, 2, r0), _bat_texel(bone, 2, r1), f);
	ap += w * vec3(dot(c0, p4), dot(c1, p4), dot(c2, p4));
	vec3 r0n = c0.xyz * u_bat_norm_scale; vec3 r1n = c1.xyz * u_bat_norm_scale; vec3 r2n = c2.xyz * u_bat_norm_scale;
	vec3 cf0 = cross(r1n, r2n); vec3 cf1 = cross(r2n, r0n); vec3 cf2 = cross(r0n, r1n);
	float sgn = dot(r0n, cf0) < 0.0 ? -1.0 : 1.0;
	an += w * sgn * vec3(dot(cf0, n3), dot(cf1, n3), dot(cf2, n3));
}
void vertex() {
	float sw = BONE_WEIGHTS.x + BONE_WEIGHTS.y + BONE_WEIGHTS.z + BONE_WEIGHTS.w;
	if (sw > 0.0 && INSTANCE_CUSTOM.y > 0.0) {
		float dur = max(INSTANCE_CUSTOM.z, 0.0001);
		float el = max(0.0, (u_bat_time - COLOR.r) * COLOR.g);
		float loc = INSTANCE_CUSTOM.w > 0.5 ? mod(el, dur) : min(el, dur);
		float fmax = max(0.0, INSTANCE_CUSTOM.y - 1.0);
		float fr = clamp((loc / dur) * fmax, 0.0, fmax);
		int r0 = int(INSTANCE_CUSTOM.x) + int(floor(fr));
		int r1 = int(INSTANCE_CUSTOM.x) + int(min(floor(fr) + 1.0, fmax));
		float frac = fract(fr);
		vec4 p4 = vec4(VERTEX, 1.0); vec3 ap = vec3(0.0); vec3 an = vec3(0.0);
		_bat_accum(int(BONE_INDICES.x), BONE_WEIGHTS.x, r0, r1, frac, p4, NORMAL, ap, an);
		_bat_accum(int(BONE_INDICES.y), BONE_WEIGHTS.y, r0, r1, frac, p4, NORMAL, ap, an);
		_bat_accum(int(BONE_INDICES.z), BONE_WEIGHTS.z, r0, r1, frac, p4, NORMAL, ap, an);
		_bat_accum(int(BONE_INDICES.w), BONE_WEIGHTS.w, r0, r1, frac, p4, NORMAL, ap, an);
		VERTEX = ap; float nl = length(an); if (nl > 0.00001) NORMAL = an / nl;
	}
}
// @ashfox:crowd-base-end
void fragment() {
	vec4 albedo = (u_has_albedo ? texture(u_albedo_tex, UV) : vec4(1.0)) * u_albedo_color;
	ALBEDO = albedo.rgb;
}
