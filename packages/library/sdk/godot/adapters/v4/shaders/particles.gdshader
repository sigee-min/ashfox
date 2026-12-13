shader_type spatial;
render_mode blend_mix, depth_draw_never, cull_disabled, ambient_light_disabled;
// @lighting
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
uniform sampler2D scene_depth : hint_depth_texture, filter_nearest, repeat_disable;
uniform int sprite;
uniform bool additive;
uniform bool soft;
uniform vec2 near_fade;
uniform float curl_frequency;
uniform float clock_s;
uniform vec2 wind;
varying vec4 tint;
varying vec4 controls;
varying vec3 world_center;

vec3 spawn_center(vec4 origin, vec3 span, vec4 h) {
	if (origin.w < 0.5) {
		float angle = h.x * TAU;
		float radius = sqrt(h.y) * span.x * 0.5;
		return origin.xyz + vec3(cos(angle) * radius, (h.z - 0.5) * span.y * 0.2, sin(angle) * radius);
	}
	vec3 extent = span;
	if (origin.w > 1.5) extent.y = min(span.y, 0.35);
	return origin.xyz + h.xyz * extent;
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
	float spread = speeds.y * (0.35 + 0.65 * h.x);
	vec3 velocity = vec3(cos(h.w * TAU) * spread, speeds.x * (0.75 + 0.5 * h.y), sin(h.w * TAU) * spread);
	vec3 center = spawn_center(origin, span.xyz, h);
	center += ashfoxParticleIntegrate(velocity, vec3(wind.x, 0.0, wind.y) * motion.y, life.w, motion.x, phase.y);
	center += ashfoxParticleCurl(center + vec3(span.w * 7.0, 0.0, h.w * 11.0), clock_s, curl_frequency, motion.z, phase.y);
	world_center = (MODEL_MATRIX * vec4(center, 1.0)).xyz;
	vec4 view = VIEW_MATRIX * vec4(world_center, 1.0);
	tint = ashfoxParticleColor(start.rgb, end.rgb, start.a, end.a, phase.x);
	tint.a *= INSTANCE_CUSTOM.z * smoothstep(near_fade.x, near_fade.y, -view.z);
	controls = vec4(h.w, motion.w, speeds.zw);
	float size = ashfoxParticleSize(life.y, life.z, phase.x) * (0.8 + 0.4 * h.w);
	if (origin.w < 0.5) size *= clamp(span.x / 0.5, 1.0, 1.8);
	float turn = h.w * TAU + phase.x * (h.z - 0.5) * 3.5;
	vec2 corner = VERTEX.xy;
	if (sprite == 3) {
		turn = (h.z - 0.5) * 0.25;
		corner *= vec2(0.45, 1.35);
	}
	float c = cos(turn);
	float s = sin(turn);
	view.xy += mat2(vec2(c,s), vec2(-s,c)) * corner * size * step(0.003, tint.a);
	MODELVIEW_MATRIX = mat4(1.0);
	VERTEX = view.xyz;
}

float sprite_mask(vec2 p, float h) {
	if (sprite == 1) return 1.0 - smoothstep(0.58, 0.95, max(abs(p.x), abs(p.y)));
	if (sprite == 2) {
		float wave = sin(p.y * 4.5 + h * 12.0) * 0.08;
		return 1.0 - smoothstep(0.42, 0.95, length(vec2((p.x + wave) * 1.45, p.y)));
	}
	if (sprite == 3) return 1.0 - smoothstep(0.28, 0.98, abs(p.x) * 2.1 + abs(p.y) * 0.85);
	vec2 q = p * 3.0 + h * 31.0;
	float lumps = sin(q.x * 1.7 + sin(q.y * 1.3)) * sin(q.y * 1.9 + sin(q.x * 1.1));
	return 1.0 - smoothstep(0.14, 1.0, length(p) + lumps * 0.15);
}

void fragment() {
	vec2 p = vec2(UV.x, 1.0 - UV.y) * 2.0 - 1.0;
	float alpha = tint.a * sprite_mask(p, controls.x);
	if (soft && controls.z > 0.0) {
		float depth = textureLod(scene_depth, SCREEN_UV, 0.0).r;
		#if CURRENT_RENDERER == RENDERER_COMPATIBILITY
			depth = depth * 2.0 - 1.0;
		#endif
		vec4 surface = INV_PROJECTION_MATRIX * vec4(SCREEN_UV * 2.0 - 1.0, depth, 1.0);
		alpha *= smoothstep(0.0, controls.z, VERTEX.z - surface.z / surface.w);
	}
	if (alpha < 0.004) discard;
	vec3 rgb = tint.rgb * (additive ? max(controls.y, 0.25) : 0.88 + 0.12 * p.y);
	ALBEDO = rgb * controls.w;
	EMISSION = rgb * mix(1.0, 0.08, controls.w);
	ALPHA = alpha;
}

void light() {
	float visibility = ATTENUATION;
	if (!LIGHT_IS_DIRECTIONAL && controls.w > 0.0) visibility *= point_visibility(world_center, mat3(INV_VIEW_MATRIX) * LIGHT);
	DIFFUSE_LIGHT += LIGHT_COLOR * visibility / PI;
}
