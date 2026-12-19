shader_type spatial;
render_mode unshaded, blend_mix, depth_draw_never, cull_disabled;
uniform int mode;
uniform float clock_s;
uniform vec3 origin;
uniform vec3 velocity;
uniform float curl;
uniform vec2 half_size;
uniform vec4 tint;
uniform sampler2D columns : filter_nearest, repeat_disable;
uniform vec4 map_bounds;
uniform float span;
varying float opacity;
varying float phase;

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
// @ashfox:generated-start weather
// Generated from packages/library/sdk/shader-core/weather.core.glsl (gdshader); do not edit.
float ashfoxWeatherChannel(uint id, uint lane) {
  uint x = ((id + 1u) ^ 0x9e3779b9u) * (0x45d9f3bu + lane * 0x119de1f3u);
  x = (x ^ (x >> 16u)) * 0x45d9f3bu;
  return float(x ^ (x >> 16u)) / 4294967296.0;
}

vec4 ashfoxWeatherSeed(uint id) {
  return vec4(ashfoxWeatherChannel(id, 0u), ashfoxWeatherChannel(id, 1u),
              ashfoxWeatherChannel(id, 2u), ashfoxWeatherChannel(id, 3u));
}

float ashfoxWeatherHeight(vec4 occ, vec2 heightRange) {
  float normH = (occ.r * 65280.0 + occ.g * 255.0) / 65535.0;
  return heightRange.x + normH * heightRange.y;
}

// Normalized column coordinates and age within the current splash cycle.
vec3 ashfoxSplashSample(vec4 seed, float clockTime) {
  float rawCycle = clockTime / 0.36 + seed.w;
  float cycle = floor(rawCycle);
  float x = ashfoxHash21(vec2(seed.x * 131.7 + cycle * 7.13, seed.y * 59.3 + 1.7));
  float z = ashfoxHash21(vec2(seed.z * 97.1 + cycle * 11.37, seed.w * 43.9 + 3.1));
  return vec3(0.04 + vec2(x, z) * 0.92, fract(rawCycle));
}

vec3 ashfoxSplashCenter(vec3 sampleData, vec2 gridOrigin, float gridSpan, float height) {
  vec2 xz = gridOrigin + sampleData.xy * gridSpan;
  float hop = sampleData.z * (1.0 - sampleData.z) * 0.24;
  return vec3(xz.x, height + 0.04 + hop, xz.y);
}

vec2 ashfoxSplashEnvelope(float age, vec4 occ) {
  return vec2(0.65 + age * 0.95, occ.a * occ.b * sin(age * 3.14159265));
}

vec3 ashfoxWeatherOffset(vec4 seed, vec3 box, vec3 base, vec3 speed, float clockTime, float sway) {
  vec3 raw = seed.xyz * box + speed * clockTime;
  if (sway > 0.0) {
    float t = clockTime * (1.1 + seed.w * 0.9) + seed.x * 29.0;
    raw.xz += vec2(sin(t), cos(t * 0.83 + seed.z * 19.0)) * sway * 0.65;
  }
  vec3 d = raw - base;
  return d - box * floor(d / box);
}

float ashfoxWeatherScale(float seed) {
  return 0.82 + seed * 0.36;
}

float ashfoxWeatherFade(vec3 rel, vec3 box, vec4 occ, vec2 heightRange, float y) {
  if (occ.a > 0.5 && y < ashfoxWeatherHeight(occ, heightRange) + 0.05) return 0.0;
  vec3 normRel = rel / box;
  vec3 edge = min(normRel, 1.0 - normRel);
  return smoothstep(0.0, 0.14, min(edge.x, min(edge.y, edge.z)));
}
// @ashfox:generated-end weather
// @ashfox:generated-start weatherMask
// Generated from packages/library/sdk/shader-core/weatherMask.core.glsl (gdshader); do not edit.
float ashfoxWeatherMask(int kind, vec2 p, float age) {
  float mask = 1.0 - smoothstep(0.2, 1.0, length(p));
  if (kind == 0) {
    mask = (1.0 - smoothstep(0.15, 0.95, abs(p.x))) * (1.0 - smoothstep(0.35, 1.0, abs(p.y)));
  } else if (kind == 2) {
    float r = length(p * vec2(1.0, 1.35));
    float ring = (1.0 - smoothstep(0.62, 0.98, r)) * smoothstep(0.25, 0.58, r);
    float crown = 1.0 - smoothstep(0.15, 0.75, length(p - vec2(0.0,0.25)));
    mask = max(ring, crown * (1.0 - age) * 0.8);
  }
  return mask;
}

float ashfoxWeatherGain(float y) {
  return 0.9 + 0.1 * y;
}
// @ashfox:generated-end weatherMask

uniform vec3 volume_size;

void vertex() {
	vec4 seed = ashfoxWeatherSeed(uint(INSTANCE_ID));
	vec3 center;
	vec3 tangent = vec3(1.0,0.0,0.0);
	vec3 across = vec3(0.0,0.0,-1.0);
	float scale;
	if (mode == 2) {
		vec3 splash = ashfoxSplashSample(seed, clock_s);
		vec4 occ = textureLod(columns, splash.xy, 0.0);
		center = ashfoxSplashCenter(splash, map_bounds.xy, span, ashfoxWeatherHeight(occ, map_bounds.zw));
		vec2 d = vec2(1.0 / float(textureSize(columns,0).x),0.0);
		float dx = ashfoxWeatherHeight(textureLod(columns,splash.xy+d,0.0),map_bounds.zw)-ashfoxWeatherHeight(textureLod(columns,splash.xy-d,0.0),map_bounds.zw);
		float dz = ashfoxWeatherHeight(textureLod(columns,splash.xy+d.yx,0.0),map_bounds.zw)-ashfoxWeatherHeight(textureLod(columns,splash.xy-d.yx,0.0),map_bounds.zw);
		tangent = normalize(vec3(2.0*d.x*span,dx,0.0));
		across = normalize(cross(ashfoxSplashNormal(dx,dz,2.0*d.x*span),tangent));
		phase = splash.z;
		vec2 envelope = ashfoxSplashEnvelope(phase, occ);
		scale = envelope.x;
		opacity = envelope.y;
	} else {
		vec3 rel = ashfoxWeatherOffset(seed, volume_size, origin, velocity, clock_s, mode == 1 ? curl : 0.0);
		center = origin + rel;
		vec4 occ = textureLod(columns, (center.xz - map_bounds.xy) / span, 0.0);
		phase = seed.w;
		scale = ashfoxWeatherScale(seed.w);
		opacity = ashfoxWeatherFade(rel, volume_size, occ, map_bounds.zw, center.y);
	}
	vec3 view = (MODELVIEW_MATRIX * vec4(center, 1.0)).xyz;
	vec2 offset = VERTEX.xy * half_size * scale * length(MODEL_MATRIX[1].xyz);
	vec3 delta = vec3(offset,0.0);
	if (mode == 2) delta = normalize(mat3(MODELVIEW_MATRIX)*tangent)*offset.x + normalize(mat3(MODELVIEW_MATRIX)*across)*offset.y;
	if (mode == 0) {
		vec3 streak = normalize(mat3(MODELVIEW_MATRIX) * -velocity);
		vec3 side = cross(streak, normalize(-view));
		if (length(side) > 0.001) delta = normalize(side) * offset.x + streak * offset.y;
	}
	MODELVIEW_MATRIX = mat4(1.0);
	VERTEX = view + delta * step(0.001, opacity);
}

void fragment() {
	vec2 p = vec2(UV.x, 1.0 - UV.y) * 2.0 - 1.0;
	float mask = ashfoxWeatherMask(mode, p, phase);
	ALBEDO = tint.rgb * ashfoxWeatherGain(p.y);
	ALPHA = tint.a * opacity * mask;
}
