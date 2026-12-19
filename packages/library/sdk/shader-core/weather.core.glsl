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
