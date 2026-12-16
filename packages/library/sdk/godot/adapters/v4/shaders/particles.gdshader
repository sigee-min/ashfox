shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, ambient_light_disabled;
// @lighting
// @ashfox:generated-start particleSurface
// Generated from packages/library/sdk/shader-core/particleSurface.core.glsl (gdshader); do not edit.
vec3 ashfoxSplashNormal(float dx, float dz, float span) {
  return normalize(vec3(-dx, span, -dz));
}

float ashfoxDepthFade(float gap, float width) {
  if (width > 0.0) { return smoothstep(0.0, width, gap); }
  return step(0.0, gap);
}
// @ashfox:generated-end particleSurface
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
// @ashfox:generated-start particles
// Generated from packages/library/sdk/shader-core/particles.core.glsl (gdshader); do not edit.
// Pure stateless ambient particle simulation kernels; requires noise.
vec4 ashfoxParticleHash4(float emitterSeed, float instanceId, float cycle) {
  vec2 base = vec2(
    emitterSeed * 13.71 + cycle * 3.17,
    instanceId * 0.61803399 + emitterSeed * 5.23
  );
  float h0 = ashfoxHash21(base);
  float h1 = ashfoxHash21(base + vec2(19.31, 7.13));
  float h2 = ashfoxHash21(base + vec2(37.73, 23.41));
  float h3 = ashfoxHash21(base + vec2(61.19, 43.87));
  return vec4(h0, h1, h2, h3);
}

// Stateless lifetime phase: returns (phase01, ageSeconds, cycleIndex).
vec3 ashfoxParticlePhase(float time, float lifetime, float phaseSeed) {
  float safeLife = max(lifetime, 0.05);
  float raw = time / safeLife + phaseSeed;
  float cycle = floor(raw);
  float phase = fract(raw);
  return vec3(phase, phase * safeLife, cycle);
}

// Closed-form displacement under buoyancy, linear drag, initial velocity, and wind advection.
vec3 ashfoxParticleIntegrate(vec3 initVel, vec3 windVel, float buoyancy, float drag, float age) {
  float t = max(age, 0.0);
  float k = max(drag, 0.0);
  float x = k * t;
  float d1 = t * (1.0 - 0.5 * x + x * x * 0.1666667);
  float d2 = t * t * (0.5 - x * 0.1666667 + x * x * 0.0416667);
  if (x > 0.001) {
    float decay = 1.0 - exp(-x);
    d1 = decay / k;
    d2 = (x - decay) / (k * k);
  }
  vec3 velDisp = initVel * d1 + windVel * max(t - d1, 0.0);
  return velDisp + vec3(0.0, buoyancy * d2, 0.0);
}

// Divergence-free curl turbulence offset sampled from pure value noise.
vec3 ashfoxParticleCurl(vec3 pos, float time, float curlFreq, float curlStrength, float age) {
  if (curlStrength <= 0.0 || age <= 0.0) {
    return vec3(0.0);
  }
  float eps = 0.25;
  vec3 p = pos * curlFreq + vec3(time * 0.31, time * 0.19, time * 0.27);
  float nXyP = ashfoxValueNoise(p.xy + vec2(0.0, eps));
  float nXyM = ashfoxValueNoise(p.xy - vec2(0.0, eps));
  float nXzP = ashfoxValueNoise(p.xz + vec2(eps, 0.0));
  float nXzM = ashfoxValueNoise(p.xz - vec2(eps, 0.0));
  float nYzP = ashfoxValueNoise(p.yz + vec2(0.0, eps));
  float nYzM = ashfoxValueNoise(p.yz - vec2(0.0, eps));
  float inv2e = 0.5 / eps;
  vec3 curl = vec3(
    (nYzP - nYzM) - (nXzP - nXzM),
    (nXzP - nXzM) - (nXyP - nXyM),
    (nXyP - nXyM) - (nYzP - nYzM)
  ) * inv2e;
  float env = clamp(age * 0.85, 0.0, 1.0);
  return curl * (curlStrength * env);
}

// Linear size interpolation over normalized particle life.
float ashfoxParticleSize(float sizeStart, float sizeEnd, float phase) {
  float p = clamp(phase, 0.0, 1.0);
  return max(mix(sizeStart, sizeEnd, p), 0.0);
}

// Linear colour and smooth birth/death alpha envelope over normalized particle life.
vec4 ashfoxParticleColor(
  vec3 colorStart,
  vec3 colorEnd,
  float alphaStart,
  float alphaEnd,
  float phase
) {
  float p = clamp(phase, 0.0, 1.0);
  float fadeIn = smoothstep(0.0, 0.1, p);
  float fadeOut = 1.0 - smoothstep(0.85, 1.0, p);
  vec3 rgb = mix(colorStart, colorEnd, p);
  float alpha = clamp(mix(alphaStart, alphaEnd, p) * fadeIn * fadeOut, 0.0, 1.0);
  return vec4(rgb, alpha);
}
// @ashfox:generated-end particles

uniform sampler2D emitters : filter_nearest, repeat_disable;
// @soft-start
uniform sampler2D scene_depth : hint_depth_texture, filter_nearest, repeat_disable;
// @soft-end
uniform int sprite;
uniform bool additive;
uniform vec2 near_fade;
uniform float curl_frequency;
uniform float clock_s;
uniform vec2 wind;
uniform vec3 ambient_eye;
uniform vec2 ambient_range;
varying vec4 tint;
varying vec3 controls;
varying vec3 world_center;

// @ashfox:generated-start particleIds
// Generated from packages/library/sdk/shader-core/particleIds.core.glsl (gdshader); do not edit.
const int ASHFOX_EMITTER_POINT = 0;
const int ASHFOX_EMITTER_BOX = 1;
const int ASHFOX_EMITTER_SURFACE = 2;
const int ASHFOX_SPRITE_PUFF = 0;
const int ASHFOX_SPRITE_VOXEL_CUBE = 1;
const int ASHFOX_SPRITE_CROSS_CARD = 2;
const int ASHFOX_SPRITE_SHARD = 3;

// Emitter shapes are packed as exact integer values in the origin texel.
bool ashfoxParticlePoint(float shape) {
  return int(shape) == ASHFOX_EMITTER_POINT;
}
// @ashfox:generated-end particleIds
// @ashfox:generated-start particleQuad
// Generated from packages/library/sdk/shader-core/particleQuad.core.glsl (gdshader); do not edit.
vec3 ashfoxParticleSpawn(vec4 emitter, vec3 extent, vec4 h) {
  if (ashfoxParticlePoint(emitter.w)) {
    float angle = h.x * 6.28318530718;
    float radius = sqrt(h.y) * extent.x * 0.5;
    return emitter.xyz + vec3(cos(angle) * radius, (h.z - 0.5) * extent.y * 0.2, sin(angle) * radius);
  }
  float height = int(emitter.w) == ASHFOX_EMITTER_SURFACE ? min(extent.y, 0.35) : extent.y;
  return emitter.xyz + h.xyz * vec3(extent.x, height, extent.z);
}

vec3 ashfoxParticleVelocity(vec2 speeds, vec4 h) {
  float spread = speeds.y * (0.35 + 0.65 * h.x);
  float angle = h.w * 6.28318530718;
  return vec3(cos(angle) * spread, speeds.x * (0.75 + 0.5 * h.y), sin(angle) * spread);
}

float ashfoxParticleExtent(float size, float shape, float radius, float seed) {
  float jittered = size * (0.8 + 0.4 * seed);
  return ashfoxParticlePoint(shape) ? jittered * clamp(radius / 0.5, 1.0, 1.8) : jittered;
}

vec2 ashfoxParticleCorner(vec2 quad, int spriteId, vec4 h, float phase) {
  float turn = h.w * 6.28318530718 + phase * (h.z - 0.5) * 3.5;
  vec2 localQuad = quad;
  if (spriteId == ASHFOX_SPRITE_SHARD) {
    turn = (h.z - 0.5) * 0.25;
    localQuad *= vec2(0.45, 1.35);
  }
  float c = cos(turn);
  float s = sin(turn);
  return vec2(c * localQuad.x - s * localQuad.y, s * localQuad.x + c * localQuad.y);
}
// @ashfox:generated-end particleQuad
// @ashfox:generated-start particleMask
// Generated from packages/library/sdk/shader-core/particleMask.core.glsl (gdshader); do not edit.
vec2 ashfoxParticleUv(int spriteId, vec2 p) {
  return (vec2(0.5) + p * 0.46875 + vec2(0.0, float(spriteId))) * vec2(1.0, 0.25);
}

float ashfoxParticleGain(bool isAdditive, float emissive, float y) {
  return isAdditive ? max(emissive, 0.25) : 0.88 + 0.12 * y + emissive;
}
// @ashfox:generated-end particleMask

float ambientFade(vec3 eye, vec3 origin, vec3 extent, vec2 limits) {
	vec3 gap = eye - clamp(eye, origin, origin + extent);
	return 1.0 - smoothstep(limits.x, limits.y, sqrt(dot(gap, gap)));
}

void vertex() {
	int row = int(INSTANCE_CUSTOM.x);
	ivec2 base = ivec2((row % 128) * 8, row / 128);
	vec4 origin = texelFetch(emitters, base, 0);
	vec4 span = texelFetch(emitters, base + ivec2(1,0), 0);
	vec4 life = texelFetch(emitters, base + ivec2(2,0), 0);
	vec4 motion = texelFetch(emitters, base + ivec2(3,0), 0);
	vec4 start = texelFetch(emitters, base + ivec2(4,0), 0);
	vec4 end = texelFetch(emitters, base + ivec2(5,0), 0);
	vec4 speeds = texelFetch(emitters, base + ivec2(6,0), 0);
	float id = INSTANCE_CUSTOM.y;
	vec3 phase = ashfoxParticlePhase(clock_s, life.x, fract(span.w + id * 0.61803399));
	vec4 h = ashfoxParticleHash4(span.w, id, phase.z);
	vec3 velocity = ashfoxParticleVelocity(speeds.xy, h);
	vec3 center = ashfoxParticleSpawn(origin, span.xyz, h);
	center += ashfoxParticleIntegrate(velocity, vec3(wind.x, 0.0, wind.y) * motion.y, life.w, motion.x, phase.y);
	center += ashfoxParticleCurl(center + vec3(span.w * 7.0, 0.0, h.w * 11.0), clock_s, curl_frequency, motion.z, phase.y);
	world_center = (MODEL_MATRIX * vec4(center, 1.0)).xyz;
	vec4 view = VIEW_MATRIX * vec4(world_center, 1.0);
	tint = ashfoxParticleColor(start.rgb, end.rgb, start.a, end.a, phase.x);
	vec3 bounds = ashfoxParticlePoint(origin.w) ? vec3(0.0) : span.xyz;
	tint.a *= ambientFade(ambient_eye, origin.xyz, bounds, ambient_range) * smoothstep(near_fade.x, near_fade.y, -view.z);
	controls = vec3(h.w, motion.w, speeds.z);
	float size = ashfoxParticleExtent(ashfoxParticleSize(life.y, life.z, phase.x), origin.w, span.x, h.w);
	vec2 corner = ashfoxParticleCorner(VERTEX.xy, sprite, h, phase.x);
	view.xy += corner * size * length(MODEL_MATRIX[1].xyz) * step(0.003, tint.a);
	MODELVIEW_MATRIX = mat4(1.0);
	VERTEX = view.xyz;
}

uniform sampler2D particle_atlas : filter_linear, repeat_disable;
void fragment() {
	vec2 p = vec2(UV.x, 1.0 - UV.y) * 2.0 - 1.0;
	vec4 texel = texture(particle_atlas, ashfoxParticleUv(sprite, p));
	float alpha = tint.a * texel.a;
// @soft-start
	if (controls.z > 0.0) {
		float depth = textureLod(scene_depth, SCREEN_UV, 0.0).r;
		#if CURRENT_RENDERER == RENDERER_COMPATIBILITY
			depth = depth * 2.0 - 1.0;
		#endif
		vec4 surface = INV_PROJECTION_MATRIX * vec4(SCREEN_UV * 2.0 - 1.0, depth, 1.0);
		alpha *= ashfoxDepthFade(VERTEX.z - surface.z / surface.w,controls.z);
	}
// @soft-end
	if (alpha < 0.004) discard;
	vec3 rgb = tint.rgb * texel.rgb * ashfoxParticleGain(additive, controls.y, p.y);
	ALBEDO = rgb;
// @lit-start
	EMISSION = rgb * 0.08;
// @lit-end
	ALPHA = alpha;
}

// @lit-start
void light() {
	float visibility = ATTENUATION;
	if (!LIGHT_IS_DIRECTIONAL) visibility *= point_visibility(world_center, point_slot(SPECULAR_AMOUNT));
	DIFFUSE_LIGHT += LIGHT_COLOR * visibility / PI;
}
// @lit-end
