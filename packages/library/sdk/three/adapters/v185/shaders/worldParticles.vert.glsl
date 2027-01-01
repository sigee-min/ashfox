attribute vec2 aInstanceMeta;

uniform sampler2D uEmitterTex;
uniform vec2 uEmitterTexSize;
uniform float uTime;
uniform vec2 uWind;
uniform int uSpriteShape;
uniform float uViewportHeight;

varying vec2 vCorner;
varying vec3 vColor;
varying float vAlpha;
varying float vSeed;
varying float vPhase;
varying float vEmissive;
varying float vViewDepth;
varying float vSoftFade;
varying float vPixelRadius;
uniform vec3 uSkyTint;

varying vec3 vWaterView;
#include <fog_pars_vertex>

// @ashfox:generated-start noise
// @ashfox:generated-end noise
// @ashfox:generated-start particles
// @ashfox:generated-end particles

// @ashfox:generated-start particleIds
// @ashfox:generated-end particleIds
// @ashfox:generated-start particleQuad
// @ashfox:generated-end particleQuad

vec4 ashfoxReadEmitterTexel(float col, float row) {
  return texture2D(uEmitterTex, (vec2(col, row) + 0.5) / uEmitterTexSize);
}

void main() {
  float emitterIdx = aInstanceMeta.x;
  float instId = aInstanceMeta.y;
  float emittersPerRow = max(1.0, uEmitterTexSize.x / 7.0);
  float texRow = floor((emitterIdx + 0.5) / emittersPerRow);
  float baseCol = (emitterIdx - texRow * emittersPerRow) * 7.0;

  vec4 t0 = ashfoxReadEmitterTexel(baseCol + 0.0, texRow);
  vec4 t1 = ashfoxReadEmitterTexel(baseCol + 1.0, texRow);
  vec4 t2 = ashfoxReadEmitterTexel(baseCol + 2.0, texRow);
  vec4 t3 = ashfoxReadEmitterTexel(baseCol + 3.0, texRow);
  vec4 t4 = ashfoxReadEmitterTexel(baseCol + 4.0, texRow);
  vec4 t5 = ashfoxReadEmitterTexel(baseCol + 5.0, texRow);
  vec4 t6 = ashfoxReadEmitterTexel(baseCol + 6.0, texRow);

  float emitterAlpha = t6.z;

  float phaseSeed = fract(t1.w + instId * 0.61803399);
  vec3 phaseInfo = ashfoxParticlePhase(uTime, t2.x, phaseSeed);
  float phase = phaseInfo.x;
  float age = phaseInfo.y;
  float cycle = phaseInfo.z;

  vec4 h = ashfoxParticleHash4(t1.w, instId, cycle);

  vec3 spawnPos = ashfoxParticleSpawn(t0, t1.xyz, h);
  vec3 initVel = ashfoxParticleVelocity(t6.xy, h);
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
  float pxPerMeter = (0.5 * max(uViewportHeight, 0.0) * abs(projectionMatrix[1][1])) / max(viewDepth, 0.05);
  float rawHalfPx = size * pxPerMeter;
  float effSize = size;
  float footprintCov = 1.0;
  if (size > 0.0001) {
    float effHalfPx = max(rawHalfPx, 1.25);
    float ratio = rawHalfPx / effHalfPx;
    footprintCov = clamp(ratio * ratio, 0.0, 1.0);
    effSize = size * (effHalfPx / max(rawHalfPx, 0.00001));
  }
  float finalAlpha = col.a * emitterAlpha * nearFade * footprintCov;

  float isLit = t6.w >= 0.0 ? 1.0 : 0.0;
  float rawSoft = isLit > 0.5 ? t6.w : -(t6.w + 1.0);
  vec3 lightTint = mix(vec3(1.0), max(uSkyTint, vec3(0.04)), isLit);

  vCorner = position.xy;
  vColor = col.rgb * lightTint;
  vAlpha = finalAlpha;
  vSeed = h.w;
  vPhase = phase;
  vEmissive = t3.w;
  vViewDepth = viewDepth;
  vSoftFade = max(rawSoft, 0.35);
  vPixelRadius = rawHalfPx;

  vec2 corner = ashfoxParticleCorner(position.xy, uSpriteShape, h, phase);
  mvPosition.xy += corner * effSize * step(0.003, finalAlpha);

  gl_Position = projectionMatrix * mvPosition;
  vWaterView = mvPosition.xyz;
  #include <fog_vertex>
}
