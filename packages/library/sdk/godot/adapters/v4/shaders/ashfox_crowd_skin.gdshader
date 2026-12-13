shader_type spatial;
// Ashfox GPU-instanced Bone Animation Texture (BAT) crowd skinning shader.
// @ashfox:crowd-base-start
// @ashfox:tuning
uniform sampler2D u_bat_tex : filter_nearest, repeat_disable;
uniform sampler2D u_albedo_tex : source_color, filter_nearest;
uniform vec4 u_albedo_color : source_color = vec4(1.0);
uniform vec3 u_bat_norm_scale = vec3(1.0, 1.0, 1.0);
uniform float u_alpha_cutoff = 0.5;
uniform bool u_has_albedo = false;
uniform float u_bat_time = 0.0;
uniform float has_sky_exposure = 0.0;
uniform float uAshfoxRainIntensity = 0.0;
uniform float uAshfoxSurfaceWetness = 0.0;
uniform float uAshfoxPuddleCoverage = 0.0;
uniform float uAshfoxRippleTime = 0.0;
uniform float uAshfoxReflectionTier = 1.0;
varying float v_sky_exposure;
varying vec3 v_wet_world_norm;
// @ashfox:generated-start noise
// Generated from packages/library/sdk/shader-core/noise.core.glsl (gdshader); do not edit.
// Pure value-noise kernels shared by sky clouds, wetness ripples and terrain detail.
float ashfoxHash21(vec2 p) {
  vec3 p3 = fract(p.xyx * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float ashfoxValueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxHash21(i);
  float b = ashfoxHash21(i + vec2(1.0, 0.0));
  float c = ashfoxHash21(i + vec2(0.0, 1.0));
  float d = ashfoxHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float ashfoxFbm2(vec2 p, float gain) {
  vec2 q = p;
  float sum = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 5; i++) {
    sum += amp * ashfoxValueNoise(q);
    q = q * 2.02 + vec2(17.0, 9.2);
    amp *= gain;
  }
  return sum;
}
// @ashfox:generated-end noise
// @ashfox:generated-start wetness
// Generated from packages/library/sdk/shader-core/wetness.core.glsl (gdshader); do not edit.
// Global rain wetness PBR; requires noise.
// Rain is gated strictly by _SKY_EXPOSURE; the cave-only _SKY_ACCESS never gates rain.
float ashfoxWetSkyMask(float skyExposure, float surfaceWetness, float dryCutoff) {
  if (surfaceWetness <= 0.0 || skyExposure <= dryCutoff) {
    return 0.0;
  }
  return clamp(surfaceWetness, 0.0, 1.0) * smoothstep(dryCutoff, 1.0, skyExposure);
}

float ashfoxWetPuddleMask(float wetMask, float puddleCoverage, float cavity, float upFacing) {
  if (wetMask <= 0.0 || puddleCoverage <= 0.0) {
    return 0.0;
  }
  float level = smoothstep(0.85, 0.97, upFacing);
  float threshold = 1.0 - puddleCoverage;
  return wetMask * level * smoothstep(threshold - 0.08, threshold + 0.08, cavity);
}

vec3 ashfoxWetRippleNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float freq = max(frequencySpeed.x, 0.1) * 1.15;
  float phase = time * frequencySpeed.y * 6.2831853;
  float w1 = ashfoxValueNoise(worldXZ * 1.65 + vec2(time * 0.31, -time * 0.23));
  float w2 = ashfoxValueNoise(worldXZ * 2.25 + vec2(-time * 0.27, time * 0.37));
  float p1 = dot(worldXZ, vec2(0.8660, 0.5000)) * freq - phase + w1 * 6.2831853;
  float p2 = dot(worldXZ, vec2(-0.5000, 0.8660)) * (freq * 1.17) - phase * 1.23 + w2 * 6.2831853;
  float p3 = dot(worldXZ, vec2(0.2588, -0.9659)) * (freq * 1.37) + phase * 0.89 + (w1 - w2) * 4.712389;
  vec2 grad = vec2(0.8660, 0.5000) * cos(p1) + vec2(-0.5000, 0.8660) * cos(p2) * 0.85 + vec2(0.2588, -0.9659) * cos(p3) * 0.7;
  float amp = rain * 0.18;
  return normalize(vec3(grad.x * amp, 1.0, grad.y * amp));
}

float ashfoxWetVerticalSheen(float wetMask, float upFacing, float viewFresnel, float gain) {
  float vertical = 1.0 - clamp(abs(upFacing), 0.0, 1.0);
  return wetMask * vertical * viewFresnel * gain;
}

float ashfoxWetShoreMask(float worldY, float localWaterY, float shoreProximity, float upFacing, float skyExposure, float dryCutoff) {
  if (shoreProximity <= 0.001 || skyExposure <= dryCutoff) {
    return 0.0;
  }
  float shoreH = worldY - localWaterY;
  if (shoreH < -0.05 || shoreH > 0.35) {
    return 0.0;
  }
  float heightFade = 1.0 - smoothstep(0.0, 0.35, max(shoreH, 0.0));
  float expFade = smoothstep(dryCutoff, 1.0, skyExposure);
  return clamp(shoreProximity, 0.0, 1.0) * heightFade * 0.85 * smoothstep(0.05, 0.45, upFacing) * expFade;
}

void ashfoxApplyWetnessPbr(inout vec3 albedo, inout float roughness, inout vec3 normal, float wetMask, float puddleMask, float porosity, vec4 darkenDropMinFlatten) {
  if (wetMask <= 0.0 && puddleMask <= 0.0) {
    return;
  }
  albedo *= 1.0 - darkenDropMinFlatten.x * clamp(porosity, 0.0, 1.0) * wetMask;
  float wetRough = max(roughness * (1.0 - darkenDropMinFlatten.y * wetMask), darkenDropMinFlatten.z);
  roughness = mix(min(roughness, wetRough), darkenDropMinFlatten.z, puddleMask);
  normal = normalize(mix(normal, vec3(0.0, 1.0, 0.0), vec3(clamp(darkenDropMinFlatten.w * puddleMask, 0.0, 1.0))));
}
// @ashfox:generated-end wetness
vec4 _bat_texel(int bone, int off, int row) {
	return texelFetch(u_bat_tex, ivec2(bone * 3 + off, row), 0);
}
// STEP visibility comes from r0. Only a visible-to-hidden edge needs
// the incoming sibling's full parent transform from the same panel.
int batNextBone(int bone, int r1, vec4 fromRow, out vec4 toRow) {
	toRow = fromRow;
	if (dot(fromRow.xyz, fromRow.xyz) == 0.0) return -1;
	toRow = _bat_texel(bone, 0, r1);
	if (dot(toRow.xyz, toRow.xyz) > 0.0) return bone;
	int width = int(textureSize(u_bat_tex, 0).x);
	int last = int(textureSize(u_bat_tex, 0).y) - 1;
	vec4 panel = _bat_texel(bone, 0, last);
	if (panel.z != -1.0) return -1;
	int address = int(panel.x * 256.0 + panel.y * 65536.0 + panel.w * 16777216.0) + r1;
	if (address < 0 || address >= last * width) return -1;
	vec4 link = _bat_texel(0, address % width, address / width);
	int candidate = int(link.x * 256.0 + link.y * 65536.0);
	if (link.z != 1.0 || candidate < 0 || candidate >= width / 3) return -1;
	toRow = _bat_texel(candidate, 0, r1);
	return candidate;
}
void _bat_accum(int bone, float w, int r0, int r1, float f, vec4 p4, vec3 n3, inout vec3 ap, inout vec3 an) {
	if (w <= 0.0) return;
	vec4 fromRow = _bat_texel(bone, 0, r0);
	vec4 toRow;
	int nextBone = batNextBone(bone, r1, fromRow, toRow);
	float blend = nextBone < 0 ? 0.0 : f;
	if (nextBone < 0) nextBone = bone;
	vec4 c0 = mix(fromRow, toRow, blend);
	vec4 c1 = mix(_bat_texel(bone, 1, r0), _bat_texel(nextBone, 1, r1), blend);
	vec4 c2 = mix(_bat_texel(bone, 2, r0), _bat_texel(nextBone, 2, r1), blend);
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
	v_sky_exposure = has_sky_exposure > 0.5 ? clamp(COLOR.b, 0.0, 1.0) : 1.0;
	v_wet_world_norm = normalize((MODEL_MATRIX * vec4(NORMAL, 0.0)).xyz);
}
// @ashfox:crowd-base-end
void fragment() {
	vec4 albedo = (u_has_albedo ? texture(u_albedo_tex, UV) : vec4(1.0)) * u_albedo_color;
	vec3 col = albedo.rgb;
	float rough = 0.78;
	vec3 wn = normalize(v_wet_world_norm);
	float wet_mask = ashfoxWetSkyMask(v_sky_exposure, uAshfoxSurfaceWetness, ASHFOX_WET_DRY_CUTOFF);
	if (wet_mask > 0.0) {
		ashfoxApplyWetnessPbr(
			col,
			rough,
			wn,
			wet_mask,
			0.0,
			0.75,
			vec4(ASHFOX_WET_POROSITY_DARKEN, ASHFOX_WET_ROUGHNESS_DROP, ASHFOX_WET_MIN_ROUGHNESS, ASHFOX_WET_NORMAL_FLATTEN)
		);
	}
	ALBEDO = col;
	ROUGHNESS = rough;
}
