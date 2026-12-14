attribute vec2 aInstanceMeta;

uniform sampler2D uEmitterTex;
uniform vec2 uEmitterTexSize;
uniform float uTime;
uniform vec4 uStage;
uniform vec2 uWind;
uniform int uSpriteShape;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vSeed;
varying float vPhase;
varying float vEmissive;
uniform vec3 uSkyTint;
#ifdef ASHFOX_PARTICLE_LIGHTS
uniform bool uParticlePost;
uniform vec3 uParticleSun;
uniform vec4 uParticleLights[ASHFOX_PARTICLE_LIGHTS];
uniform vec4 uParticlePowers[ASHFOX_PARTICLE_LIGHTS];
uniform int uParticleLightCount;
uniform int uShadowCount;
uniform mat4 uShadowMatrix[ASHFOX_PARTICLE_CASCADES];
uniform float uShadowEnd[ASHFOX_PARTICLE_CASCADES];
uniform float uShadowBias[ASHFOX_PARTICLE_CASCADES];
#ifdef ASHFOX_SHADOW_COMPARE
uniform highp sampler2DShadow tSunDepth[ASHFOX_PARTICLE_CASCADES];
float particleShadow(highp sampler2DShadow tex, vec3 p) {
  return texture(tex,p);
}
#else
uniform highp sampler2D tSunDepth[ASHFOX_PARTICLE_CASCADES];
float particleShadow(highp sampler2D tex, vec3 p) {
  float stored = texture2D(tex,p.xy).r;
  #ifdef USE_REVERSED_DEPTH_BUFFER
    return step(stored,p.z);
  #else
    return step(p.z,stored);
  #endif
}
#endif
varying vec2 vParticleDepth;

float particleVisibility(vec3 center) {
  if (uShadowCount == 0) return 1.0;
  int i = 0;
  for (int j = 0; j < ASHFOX_PARTICLE_CASCADES; ++j) {
    if (j >= uShadowCount || -center.z <= uShadowEnd[j]) break;
    i++;
  }
  if (i >= uShadowCount) return 1.0;
  vec3 p = (uShadowMatrix[i] * vec4(center,1.0)).xyz;
  p.z += uShadowBias[i];
  if (any(lessThan(p,vec3(0.0))) || any(greaterThan(p,vec3(1.0)))) return 1.0;
  // WebGL requires constant sampler indices.
  if (i == 0) return particleShadow(tSunDepth[0],p);
  #if ASHFOX_PARTICLE_CASCADES > 1
    if (i == 1) return particleShadow(tSunDepth[1],p);
  #endif
  #if ASHFOX_PARTICLE_CASCADES > 2
    if (i == 2) return particleShadow(tSunDepth[2],p);
  #endif
  #if ASHFOX_PARTICLE_CASCADES > 3
    if (i == 3) return particleShadow(tSunDepth[3],p);
  #endif
  return 1.0;
}

vec3 particleLight(vec3 center) {
  vec3 light = uSkyTint * 0.08 + uParticleSun * particleVisibility(center);
  for (int i = 0; i < ASHFOX_PARTICLE_LIGHTS; i++) {
    if (i >= uParticleLightCount) break;
    vec3 delta = uParticleLights[i].xyz - center;
    float range = uParticleLights[i].w;
    float d2 = dot(delta,delta);
    if (range > 0.0 && d2 >= range * range) continue;
    float ratio = range > 0.0 ? d2 / (range * range) : 0.0;
    float fade = 1.0 - ratio * ratio;
    light += uParticlePowers[i].rgb * fade * fade / pow(max(d2,0.25),0.5*uParticlePowers[i].w);
  }
  return light;
}
#endif

#include <fog_pars_vertex>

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
// @ashfox:generated-start particles
// Generated from packages/library/sdk/shader-core/particles.core.glsl (glsl); do not edit.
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

// @ashfox:generated-start particleIds
// Generated from packages/library/sdk/shader-core/particleIds.core.glsl (glsl); do not edit.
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
// Generated from packages/library/sdk/shader-core/particleQuad.core.glsl (glsl); do not edit.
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

vec4 ashfoxReadEmitterTexel(float col, float row) {
  return texture2D(uEmitterTex, (vec2(col, row) + 0.5) / uEmitterTexSize);
}

void main() {
  float emitterIdx = aInstanceMeta.x;
  float instId = aInstanceMeta.y;
  float emittersPerRow = max(1.0, uEmitterTexSize.x / 8.0);
  float texRow = floor((emitterIdx + 0.5) / emittersPerRow);
  float baseCol = (emitterIdx - texRow * emittersPerRow) * 8.0;

  vec4 t0 = ashfoxReadEmitterTexel(baseCol + 0.0, texRow);
  vec4 t1 = ashfoxReadEmitterTexel(baseCol + 1.0, texRow);
  vec4 t2 = ashfoxReadEmitterTexel(baseCol + 2.0, texRow);
  vec4 t3 = ashfoxReadEmitterTexel(baseCol + 3.0, texRow);
  vec4 t4 = ashfoxReadEmitterTexel(baseCol + 4.0, texRow);
  vec4 t5 = ashfoxReadEmitterTexel(baseCol + 5.0, texRow);
  vec4 t6 = ashfoxReadEmitterTexel(baseCol + 6.0, texRow);
  vec4 t7 = ashfoxReadEmitterTexel(baseCol + 7.0, texRow);

  float stageLevel = clamp(dot(t6, uStage), 0.0, 1.0);
  float emitterAlpha = stageLevel * t7.z;

  float phaseSeed = fract(t1.w + instId * 0.61803399);
  vec3 phaseInfo = ashfoxParticlePhase(uTime, t2.x, phaseSeed);
  float phase = phaseInfo.x;
  float age = phaseInfo.y;
  float cycle = phaseInfo.z;

  vec4 h = ashfoxParticleHash4(t1.w, instId, cycle);

  vec3 spawnPos = ashfoxParticleSpawn(t0, t1.xyz, h);
  vec3 initVel = ashfoxParticleVelocity(t7.xy, h);
  vec3 windVel = vec3(uWind.x, 0.0, uWind.y) * (t3.y * ASHFOX_PARTICLE_WIND_SCALE);

  vec3 disp = ashfoxParticleIntegrate(initVel, windVel, t2.w, t3.x, age);
  vec3 basePos = spawnPos + disp;
  vec3 curlOffset = ashfoxParticleCurl(
    basePos + vec3(t1.w * 7.0, 0.0, h.w * 11.0),
    uTime,
    ASHFOX_PARTICLE_CURL_FREQ,
    t3.z,
    age
  );
  vec3 center = basePos + curlOffset;

  float size = ashfoxParticleExtent(ashfoxParticleSize(t2.y, t2.z, phase), t0.w, t1.x, h.w);
  vec4 col = ashfoxParticleColor(t4.rgb, t5.rgb, t4.a, t5.a, phase);

  vec4 mvPosition = modelViewMatrix * vec4(center, 1.0);
  float viewDepth = -mvPosition.z;
  float nearFade = smoothstep(
    ASHFOX_PARTICLE_SOFT_FADE_START,
    ASHFOX_PARTICLE_SOFT_FADE_END,
    viewDepth
  );
  float finalAlpha = col.a * emitterAlpha * nearFade;

  vCorner = position.xy;
  vColor = col.rgb;
  vAlpha = finalAlpha;
  vSeed = h.w;
  vPhase = phase;
  vEmissive = t3.w;
  bool lit = t7.w >= 0.0;
  #ifdef ASHFOX_PARTICLE_LIGHTS
    vParticleDepth = vec2(viewDepth,lit ? t7.w : -1.0 - t7.w);
    if (lit && uParticlePost) vColor *= particleLight(mvPosition.xyz);
  #endif

  vec2 corner = ashfoxParticleCorner(position.xy, uSpriteShape, h, phase);
  mvPosition.xy += corner * size * step(0.003, finalAlpha);

  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
