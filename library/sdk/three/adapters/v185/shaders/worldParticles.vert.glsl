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
varying float vLitTint;

#include <fog_pars_vertex>

// @ashfox:generated-start noise
// Generated from library/sdk/shader-core/noise.core.glsl (glsl); do not edit.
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
// Generated from library/sdk/shader-core/particles.core.glsl (glsl); do not edit.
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

  vec3 spawnPos = t0.xyz;
  if (t0.w < 0.5) {
    float ang = h.x * 6.2831853;
    float rad = sqrt(h.y) * t1.x * 0.5;
    spawnPos += vec3(cos(ang) * rad, (h.z - 0.5) * t1.y * 0.2, sin(ang) * rad);
  } else if (t0.w < 1.5) {
    spawnPos += h.xyz * t1.xyz;
  } else {
    spawnPos += vec3(h.x * t1.x, h.y * min(t1.y, 0.35), h.z * t1.z);
  }

  float spreadAng = h.w * 6.2831853;
  float spreadMag = t7.y * (0.35 + 0.65 * h.x);
  vec3 initVel = vec3(
    cos(spreadAng) * spreadMag,
    t7.x * (0.75 + 0.5 * h.y),
    sin(spreadAng) * spreadMag
  );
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

  float radiusBoost = t0.w < 0.5 ? clamp(t1.x / 0.5, 1.0, 1.8) : 1.0;
  float size = ashfoxParticleSize(t2.y, t2.z, phase) * radiusBoost * (0.8 + 0.4 * h.w);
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
  vLitTint = t7.w;

  float turn = h.w * 6.2831853 + phase * (h.z - 0.5) * 3.5;
  vec2 localQuad = position.xy;
  if (uSpriteShape == 3) {
    turn = (h.z - 0.5) * 0.25;
    localQuad *= vec2(0.45, 1.35);
  }
  float c = cos(turn);
  float s = sin(turn);
  vec2 corner = mat2(c, s, -s, c) * localQuad;
  mvPosition.xy += corner * size * step(0.003, finalAlpha);

  gl_Position = projectionMatrix * mvPosition;
  #include <fog_vertex>
}
