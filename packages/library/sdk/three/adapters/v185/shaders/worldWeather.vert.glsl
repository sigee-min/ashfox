uniform float uTime;
uniform float uSoftFade;
uniform float uMode;
uniform float uIntensity;
uniform vec3 uVolumeOrigin;
uniform vec3 uVolumeSize;
uniform vec2 uWind;
uniform float uFallSpeed;
uniform float uWindCoupling;
uniform float uCurlStrength;
uniform vec2 uSize;
uniform vec3 uColor;
uniform float uAlpha;
uniform sampler2D uOcclusionMap;
uniform vec4 uOcclusionBounds;
uniform vec2 uOcclusionRange;
uniform vec3 uLampPos[8];
uniform vec3 uLampColor[8];
uniform int uLampCount;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vPhase;

varying vec3 vWaterView;
#include <fog_pars_vertex>

// @ashfox:generated-start particleSurface
// Generated from packages/library/sdk/shader-core/particleSurface.core.glsl (glsl); do not edit.
vec3 ashfoxSplashNormal(float dx, float dz, float span) {
  return normalize(vec3(-dx, span, -dz));
}

float ashfoxDepthFade(float gap, float width) {
  if (width > 0.0) { return smoothstep(0.0, width, gap); }
  return step(0.0, gap);
}
// @ashfox:generated-end particleSurface
// @ashfox:generated-start noise
// Generated from packages/library/sdk/shader-core/noise.core.glsl (glsl); do not edit.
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
// Generated from packages/library/sdk/shader-core/weather.core.glsl (glsl); do not edit.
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

void collapseWeatherVertex() {
  vCorner = vec2(0.0);
  vColor = vec3(0.0);
  vAlpha = 0.0;
  vPhase = 0.0;
  gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}

bool isWeatherQuadOutsideFrustum(vec3 worldCenter, vec3 halfAxisX, vec3 halfAxisY) {
  mat4 vp = projectionMatrix * viewMatrix;
  vec4 c = vp * vec4(worldCenter, 1.0);
  vec4 du = vp * vec4(halfAxisX, 0.0);
  vec4 dv = vp * vec4(halfAxisY, 0.0);
  if (c.x + c.w + abs(du.x + du.w) + abs(dv.x + dv.w) < 0.0) return true;
  if (c.w - c.x + abs(du.w - du.x) + abs(dv.w - dv.x) < 0.0) return true;
  if (c.y + c.w + abs(du.y + du.w) + abs(dv.y + dv.w) < 0.0) return true;
  if (c.w - c.y + abs(du.w - du.y) + abs(dv.w - dv.y) < 0.0) return true;
  if (c.z + c.w + abs(du.z + du.w) + abs(dv.z + dv.w) < 0.0) return true;
  if (c.w - c.z + abs(du.w - du.z) + abs(dv.w - dv.z) < 0.0) return true;
  return false;
}

void main() {
  if (uIntensity <= 0.001) {
    collapseWeatherVertex();
    return;
  }

  vec4 seed = ashfoxWeatherSeed(uint(gl_InstanceID));
  vec3 camRight = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
  vec3 camUp = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
  vec2 corner = position.xy;

  // Fine ground micro-splashes (uMode >= 1.5): exposed up-facing surfaces only.
  if (uMode >= 1.5) {
    vec3 samp = ashfoxSplashSample(seed, uTime);
    vec2 occUv = samp.xy;
    vec4 occ = texture2D(uOcclusionMap, occUv);
    if (occ.a <= 0.5 || occ.b <= 0.5) {
      collapseWeatherVertex();
      return;
    }
    float span = 1.0 / max(uOcclusionBounds.z, 0.0001);
    float groundY = ashfoxWeatherHeight(occ, uOcclusionRange);
    vec3 localCenter = ashfoxSplashCenter(samp, uOcclusionBounds.xy, span, groundY);
    localCenter.y = groundY + 0.04;
    vec3 worldCenter = (modelMatrix * vec4(localCenter, 1.0)).xyz;
    vec2 env = ashfoxSplashEnvelope(samp.z, occ);
    float rootScale = length(modelMatrix[1].xyz);
    // Orient micro-splash rings flat on the horizontal ground plane (never floating billboards on walls).
    float sR = uSize.x * (0.45 + samp.z * 0.95) * ashfoxWeatherScale(seed.w) * rootScale;
    vec3 halfX = vec3(sR, 0.0, 0.0);
    vec3 halfY = vec3(0.0, 0.0, sR);
    if (isWeatherQuadOutsideFrustum(worldCenter, halfX, halfY)) {
      collapseWeatherVertex();
      return;
    }
    vec3 worldPos = worldCenter + halfX * corner.x + halfY * corner.y;
    vec4 mvPosition = viewMatrix * vec4(worldPos, 1.0);
    float camFade = ashfoxDepthFade(-mvPosition.z - 0.5, 1.2);
    vCorner = corner;
    vColor = uColor;
    vAlpha = uAlpha * env.y * camFade * clamp(uIntensity, 0.0, 1.0) * 0.72;
    vPhase = samp.z;
    gl_Position = projectionMatrix * mvPosition;
    vWaterView = mvPosition.xyz;
  #include <fog_vertex>
    return;
  }

  vec3 vel = vec3(uWind.x * uWindCoupling, uFallSpeed, uWind.y * uWindCoupling);
  vec3 rel = ashfoxWeatherOffset(seed, uVolumeSize, uVolumeOrigin, vel, uTime, uMode >= 0.5 ? uCurlStrength : 0.0);
  vec3 localCenter = uVolumeOrigin + rel;
  vec3 worldCenter = (modelMatrix * vec4(localCenter, 1.0)).xyz;
  vec3 axisX = camRight;
  vec3 axisY = camUp;
  float rootScale = length(modelMatrix[1].xyz);
  float sizeScale = ashfoxWeatherScale(seed.w) * rootScale;
  float halfW = uSize.x * sizeScale;
  float halfH = uSize.y * sizeScale;
  if (uMode < 0.5) {
    vec3 worldStreak = mat3(modelMatrix) * (-vel);
    float streakLen = length(worldStreak);
    vec3 streakDir = streakLen > 0.0001 ? worldStreak / streakLen : vec3(0.0, 1.0, 0.0);
    vec3 toCam = cameraPosition - worldCenter;
    float viewDist = max(length(toCam), 0.25);
    vec3 viewDir = toCam / viewDist;
    vec3 side = cross(streakDir, viewDir);
    float sideLen = length(side);
    if (sideLen > 0.001) {
      axisX = side / sideLen;
      axisY = streakDir;
    }
    // Keep rain hairlines smooth & continuous (never dotted/aliased bars).
    halfW = clamp(max(halfW, viewDist * 0.0019 * rootScale), 0.006 * rootScale, 0.044 * rootScale);
    halfH *= clamp(0.75 + seed.x * 0.50, 0.75, 1.25);
  }
  vec3 halfX = axisX * halfW;
  vec3 halfY = axisY * halfH;
  if (isWeatherQuadOutsideFrustum(worldCenter, halfX, halfY)) {
    collapseWeatherVertex();
    return;
  }

  vec2 occUv = (localCenter.xz - uOcclusionBounds.xy) * uOcclusionBounds.z;
  vec4 occ = vec4(0.0);
  if (occUv.x >= 0.0 && occUv.x <= 1.0 && occUv.y >= 0.0 && occUv.y <= 1.0) {
    occ = texture2D(uOcclusionMap, occUv);
  }
  float edgeFade = ashfoxWeatherFade(rel, uVolumeSize, occ, uOcclusionRange, localCenter.y);
  if (occ.a > 0.5) {
    edgeFade *= ashfoxDepthFade(localCenter.y - ashfoxWeatherHeight(occ, uOcclusionRange), uSoftFade);
  }
  if (edgeFade <= 0.0) {
    collapseWeatherVertex();
    return;
  }

  vec3 worldPos = worldCenter + halfX * corner.x + halfY * corner.y;

  // Local lantern scattering along nearby rain streaks (warm amber halos around lamps).
  vec3 litColor = uColor;
  float lampBoost = 0.0;
  if (uMode < 0.5 && uLampCount > 0) {
    vec3 lampLight = vec3(0.0);
    for (int i = 0; i < 8; i++) {
      if (i >= uLampCount) break;
      vec3 dL = worldCenter - uLampPos[i];
      float d2 = dot(dL, dL);
      // Tight local lamp-volume scatter so streaks glow intimately around lanterns (ref1)
      // while high sky streaks remain delicate cool silver.
      float att = 1.0 / (1.0 + d2 * 0.28);
      lampLight += uLampColor[i] * (att * smoothstep(49.0, 1.5, d2));
    }
    float lPeak = max(lampLight.r, max(lampLight.g, lampLight.b));
    if (lPeak > 0.001) {
      litColor = mix(litColor, lampLight / lPeak, clamp(lPeak * 0.58, 0.0, 0.72));
      lampBoost = clamp(lPeak * 0.52, 0.0, 0.65);
    }
  }

  vec4 mvPosition = viewMatrix * vec4(worldPos, 1.0);
  float camMin = uMode < 0.5 ? 1.8 : 0.35;
  float camSoft = uMode < 0.5 ? max(uSoftFade * 2.5, 2.2) : max(uSoftFade * 2.0, 0.4);
  float camFade = ashfoxDepthFade(-mvPosition.z - camMin, camSoft);
  vCorner = corner;
  vColor = litColor;
  float baseAlpha = uMode < 0.5 ? uAlpha * (0.58 + lampBoost * 0.55) : uAlpha;
  vAlpha = clamp(baseAlpha, 0.0, 0.92) * edgeFade * camFade * clamp(uIntensity, 0.0, 1.0);
  vPhase = seed.w;
  gl_Position = projectionMatrix * mvPosition;
  vWaterView = mvPosition.xyz;
  #include <fog_vertex>
}
