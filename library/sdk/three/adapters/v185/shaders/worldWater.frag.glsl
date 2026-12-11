uniform float uTime;
uniform float uFlowSpeed;
uniform float uClarity;
uniform float uWaveHeight;
uniform float uRefraction;
uniform float uFoamStrength;
uniform float uFoamStyle;
uniform float uFoamBandWidthM;
uniform float uFoamPersistenceS;
uniform float uChoppiness;
uniform float uUseResolvedExtinction;
uniform float uCausticsStrength;
uniform float uGodRayStrength;
uniform float uUnderwaterClarity;
uniform float uHasRippleMap;
uniform sampler2D uRippleMap;
uniform float uHasEnvMap;
uniform sampler2D uEnvMap;
uniform float uHasPlanarRefl;
uniform sampler2D uPlanarReflMap;
uniform float uHasSceneDepth;
uniform sampler2D uSceneColorMap;
uniform sampler2D uSceneDepthMap;
uniform float uCameraNear;
uniform float uCameraFar;
uniform vec2 uResolution;
uniform float uWaterY;
uniform float uIsUnderwater;
uniform float uHasDepth;
uniform float uCameraSubterraneanFactor;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uHorizonColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform vec3 uWaterShallowCol;
uniform vec3 uWaterDeepCol;
uniform vec3 uWaterAbsorbCoeff;
uniform vec3 uWaterShoreAbsorbCoeff;
uniform vec3 uWaterSssTint;
uniform vec3 uSkyIrradiance;
uniform float uDaylight;
uniform float uRainIntensity;
uniform float uWetness;
uniform float uAshfoxRippleTime;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
varying vec3 vCascade;
varying float vViewZ;
varying float vWaveCrest;
varying float vMarine;
varying vec4 vReflCoord;
varying float vSkyAccess;
varying float vSkyExposure;
varying vec4 vAshfoxAerial;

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
// @ashfox:generated-start waterOptics
// Generated from library/sdk/shader-core/waterOptics.core.glsl (glsl); do not edit.
// Physically based water optics: Beer-Lambert extinction, sun/sky irradiance, Schlick Fresnel, GGX + Toksvig.
vec3 ashfoxBeerLambert(vec3 extinctionPerMeter, float depthMeters) {
  return exp(-extinctionPerMeter * max(depthMeters, 0.0));
}

float ashfoxSchlickFresnel(float cosTheta, float f0, float fresnelMax) {
  float m = 1.0 - clamp(cosTheta, 0.0, 1.0);
  float m2 = m * m;
  return min(f0 + (1.0 - f0) * m2 * m2 * m, fresnelMax);
}

float ashfoxGgxToksvigSpec(vec3 n, vec3 v, vec3 l, float roughness, float viewDistMeters, vec2 toksvigDistGain) {
  float fade = clamp(viewDistMeters / max(toksvigDistGain.x, 0.001), 0.0, 1.0);
  float rough = clamp(roughness + toksvigDistGain.y * fade, 0.0, 1.0);
  float a = max(rough * rough, 0.002);
  float nl = dot(n, l);
  float nv = dot(n, v);
  vec3 hv = v + l;
  float hh = dot(hv, hv);
  if (nl <= 0.0 || nv <= 0.0 || hh <= 0.000001) {
    return 0.0;
  }
  float nh = clamp(dot(n, hv) / sqrt(hh), 0.0, 1.0);
  nl = min(nl, 1.0);
  nv = max(min(nv, 1.0), 0.0001);
  float a2 = a * a;
  float d = nh * nh * (a2 - 1.0) + 1.0;
  float k = a * 0.5;
  float vis = 0.25 / ((nl * (1.0 - k) + k) * (nv * (1.0 - k) + k));
  return a2 / (3.14159265 * d * d) * vis * nl;
}

float ashfoxSoftShoulderCap(float x, float shoulder, float cap) {
  if (x <= shoulder) {
    return x;
  }
  float range = max(cap - shoulder, 0.0001);
  return shoulder + range * (1.0 - exp(-(x - shoulder) / range));
}

// Solar irradiance reaching the water: fades through civil twilight and is exactly zero at night.
vec3 ashfoxSunIrradiance(vec3 sunColor, float sunHeight) {
  return sunColor * smoothstep(-0.04, 0.25, sunHeight);
}

vec3 ashfoxWaterIrradiance(vec3 skyIrradiance, vec3 sunIrradiance, float sunNdotL) {
  return skyIrradiance + sunIrradiance * clamp(sunNdotL, 0.0, 1.0);
}

vec3 ashfoxWaterExtinction(vec3 riverExtinction, vec3 marineExtinction, float marine, float clarity01) {
  return mix(riverExtinction, marineExtinction, clamp(marine, 0.0, 1.0)) * (1.35 - 0.85 * clamp(clarity01, 0.0, 1.0));
}

vec3 ashfoxWaterInScatter(vec3 shallowScatter, vec3 deepScatter, vec3 irradiance, vec3 transmit) {
  return mix(deepScatter, shallowScatter, clamp(transmit.y, 0.0, 1.0)) * irradiance;
}

vec3 ashfoxBeerLambertBody(vec3 background, vec3 inScatter, vec3 transmit) {
  return background * transmit + inScatter * (1.0 - transmit);
}

vec3 ashfoxWaterSss(vec3 v, vec3 l, vec3 sunIrradiance, vec3 tint, float weight) {
  vec3 lift = l + vec3(0.0, 0.35, 0.0);
  float liftLen = max(sqrt(dot(lift, lift)), 0.0001);
  float core = clamp(dot(-v, l), 0.0, 1.0);
  float halo = clamp(dot(-v, lift) / liftLen, 0.0, 1.0);
  float phase = core * core * core * core * 0.68 + pow(halo, 2.5) * 0.32;
  return tint * sunIrradiance * (phase * max(weight, 0.0));
}

float ashfoxWaterSurfaceAlpha(vec3 transmit, float reflectance, float minAlpha) {
  float opacity = 1.0 - dot(transmit, vec3(0.2126, 0.7152, 0.0722));
  return clamp(opacity + clamp(reflectance, 0.0, 1.0) * (1.0 - opacity), minAlpha, 0.98);
}

// Final straight-alpha water colour. With a refracted scene colour (hasSceneColor = 1) the body
// already carries the RGB Beer-Lambert transmission of the displaced background, so the surface
// is written opaque and the transmission is applied exactly once. Without one, the undisplaced
// framebuffer is attenuated by the blend and the body adds only its own in-scatter coverage.
vec3 ashfoxWaterComposite(vec3 body, vec3 reflection, vec3 transmit, float reflectance, float surfaceAlpha, float hasSceneColor) {
  float f = clamp(reflectance, 0.0, 1.0);
  if (hasSceneColor > 0.5) {
    return mix(body, reflection, f);
  }
  float bodyOpacity = 1.0 - dot(transmit, vec3(0.2126, 0.7152, 0.0722));
  return (reflection * f + body * bodyOpacity * (1.0 - f)) / max(surfaceAlpha, 0.001);
}

float ashfoxWaterCompositeAlpha(float surfaceAlpha, float hasSceneColor) {
  if (hasSceneColor > 0.5) {
    return 1.0;
  }
  return surfaceAlpha;
}

// Opaque scene composite for a surface written with blending disabled. The shaded surface (its body
// already carries the RGB Beer-Lambert transmission of the refracted bed) covers the coverage share
// of the pixel; the undisplaced scene colour captured after opaques shows through the remainder.
vec3 ashfoxWaterSceneComposite(vec3 surface, vec3 scene, float coverage) {
  return mix(scene, surface, clamp(coverage, 0.0, 1.0));
}

float ashfoxWaterCaustics(vec2 worldXZ, float time, float strength, float depthMeters) {
  vec2 p = worldXZ * 0.35;
  float w1 = sin(p.x * 3.1 + time * 1.3) * cos(p.y * 2.7 - time * 0.9);
  float w2 = sin((p.x + p.y) * 4.3 - time * 1.7);
  float c = pow(clamp(0.5 + 0.25 * (w1 + w2), 0.0, 1.0), 6.0);
  return c * strength * exp(-0.35 * max(depthMeters, 0.0));
}
// @ashfox:generated-end waterOptics
// @ashfox:generated-start wetness
// Generated from library/sdk/shader-core/wetness.core.glsl (glsl); do not edit.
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

float fbm2(vec2 p) {
  float v = 0.55 * ashfoxValueNoise(p);
  v += 0.30 * ashfoxValueNoise(p * 2.13 + vec2(3.7, 1.9));
  v += 0.15 * ashfoxValueNoise(p * 4.31 - vec2(2.3, 5.1));
  return v;
}

float linearizeSceneDepth(float rawD) {
  float ndc = rawD * 2.0 - 1.0;
  return (2.0 * uCameraNear * uCameraFar) / max(uCameraFar + uCameraNear - ndc * (uCameraFar - uCameraNear), 0.0001);
}

vec3 sampleRipple(vec2 uv, float gain) {
  if (uHasRippleMap > 0.5) {
    vec3 m = texture2D(uRippleMap, uv).xyz * 2.0 - 1.0;
    return normalize(vec3(m.x * gain, 1.0, m.y * gain));
  }
  float hL = ashfoxValueNoise(uv * 8.0 + vec2(-0.08, 0.0));
  float hR = ashfoxValueNoise(uv * 8.0 + vec2(0.08, 0.0));
  float hD = ashfoxValueNoise(uv * 8.0 + vec2(0.0, -0.08));
  float hU = ashfoxValueNoise(uv * 8.0 + vec2(0.0, 0.08));
  return normalize(vec3((hL - hR) * gain * 0.55, 1.0, (hD - hU) * gain * 0.55));
}

vec3 sampleSkyFallback(vec3 dir, vec3 sunDir) {
  float h = clamp(dir.y, 0.0, 1.0);
  vec3 skyCol = mix(uHorizonColor, uSkyColor, pow(h, 0.55));
  float sunDot = max(dot(normalize(dir), sunDir), 0.0);
  return skyCol + uSunColor * (pow(sunDot, 220.0) * 1.45 + pow(sunDot, 16.0) * 0.16);
}

vec3 sampleEnvReflection(vec3 reflDir, vec3 sunDir) {
  if (uHasEnvMap > 0.5) {
    vec3 d = normalize(reflDir);
    vec2 equirectUv = vec2(atan(d.z, d.x) * 0.15915494 + 0.5, asin(clamp(d.y, -1.0, 1.0)) * 0.31830989 + 0.5);
    return texture2D(uEnvMap, equirectUv).rgb;
  }
  return sampleSkyFallback(reflDir, sunDir);
}

vec3 softShoulderCap(vec3 col) {
  float lum = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  float knee = 0.78;
  float cap = ASHFOX_BLOOM_SAFE_MAX_LUM;
  if (lum <= knee) return col;
  float excess = lum - knee;
  float span = cap - knee;
  float compressed = knee + span * (excess / (excess + span));
  return col * (compressed / lum);
}

float ashfoxWaterFoamScale(float style, float strength, float referenceStrength) {
  return smoothstep(0.0, 1.0, style) * max(strength, 0.0) / referenceStrength;
}

float ashfoxSurfaceFoamWeight(float contact, float rapids, float waveCap, float scale, float style) {
  float surf = smoothstep(1.0, 2.0, style) * (1.0 - smoothstep(2.0, 3.0, style));
  float rapidStyle = smoothstep(2.0, 3.0, style);
  return clamp(max(max(contact * (1.0 + surf * 0.35), rapids * (1.0 + rapidStyle * 0.55)), waveCap) * scale, 0.0, 1.0);
}

float ashfoxCascadeFoamWeight(float wisp, float crest, float impact, float scale) {
  return max(clamp(wisp * scale, 0.0, 1.0) * 0.14,
    max(clamp(crest * scale, 0.0, 1.0) * 0.20, clamp(impact * scale, 0.0, 1.0) * 0.30));
}

void main() {
  vec2 screenUv = clamp(gl_FragCoord.xy / max(uResolution, vec2(1.0)), vec2(0.001), vec2(0.999));
  float centerSceneZ = uCameraFar;
  if (uHasSceneDepth > 0.5) {
    centerSceneZ = linearizeSceneDepth(texture2D(uSceneDepthMap, screenUv).r);
    if (centerSceneZ + 0.025 < vViewZ) discard;
  }

  vec3 toCam = cameraPosition - vWorldPos;
  float dist = length(toCam);
  vec3 V = dist > 0.001 ? toCam / dist : vec3(0.0, 1.0, 0.0);
  vec3 L = normalize(uSunDir);
  vec3 surfN = normalize(vWorldNormal);
  float isVert = 1.0 - abs(surfN.y);

  float crestMask = clamp(vCascade.x, 0.0, 1.0);
  float fallMask = clamp(max(vCascade.y, smoothstep(ASHFOX_FALL_VERT_MIN, ASHFOX_FALL_VERT_MAX, isVert)), 0.0, 1.0);
  float impactMask = clamp(vCascade.z, 0.0, 1.0);

  float flowSpd = length(vFlow);
  float depth = uHasDepth > 0.5 ? max(vDepth, 0.0) : 2.5;
  float t = uTime * max(uFlowSpeed, 0.0);
  float phaseRate = ASHFOX_FLOW_PHASE_RATE;
  float p0 = fract(t * phaseRate);
  float p1 = fract(p0 + 0.5);
  float pBlend = abs(p0 * 2.0 - 1.0);

  float distNormFade = 1.0 - smoothstep(ASHFOX_TOKSVIG_DIST_M, ASHFOX_TOKSVIG_FAR_M, dist);
  vec2 worldXZ = vWorldPos.xz;
  float fallUvY = vUv.y * ASHFOX_WATER_UV_METRES;
  float gravStretch = sqrt(max(1.0 + 19.6 * max(fallUvY, 0.0), 1.0));
  vec2 fallFlowUv = vec2(vUv.x, (fallUvY / (0.85 + 0.22 * gravStretch)) / ASHFOX_WATER_UV_METRES);
  vec2 baseUv = mix(worldXZ / ASHFOX_WATER_UV_METRES, fallFlowUv, step(0.35, isVert));
  vec2 flowOffset0 = vFlow * (p0 * 0.55);
  vec2 flowOffset1 = vFlow * (p1 * 0.55);
  float waveAmp = max(uWaveHeight, 0.0) * (1.0 - fallMask * 0.35);
  float chopGain = clamp(uChoppiness / 0.35, 0.25, 2.5);
  float gain = (0.36 + 0.64 * distNormFade) * waveAmp * chopGain;
  vec3 tangN;
  if (flowSpd < 0.04) {
    tangN = sampleRipple(baseUv * 1.45 + vec2(t * 0.015, -t * 0.011), gain);
  } else {
    vec3 nA = sampleRipple(baseUv * 1.45 - flowOffset0 + vec2(t * 0.015, -t * 0.011), gain);
    vec3 nB = sampleRipple(baseUv * 1.85 - flowOffset1 + vec2(-t * 0.013, t * 0.018) + vec2(0.37, 0.61), gain);
    tangN = normalize(mix(nA, nB, pBlend));
  }

  vec3 N = surfN;
  if (isVert < 0.35) {
    vec3 upRef = abs(surfN.z) < 0.95 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 Tvec = normalize(cross(upRef, surfN));
    vec3 Bvec = cross(surfN, Tvec);
    N = normalize(Tvec * tangN.x + surfN * tangN.y + Bvec * tangN.z);
  } else {
    vec3 rightVec = normalize(cross(vec3(0.0, 1.0, 0.0), surfN));
    vec3 downVec = cross(surfN, rightVec);
    N = normalize(surfN * tangN.y + rightVec * tangN.x * 0.55 + downVec * tangN.z * 0.55);
  }

  float rainMask = ashfoxWetSkyMask(vSkyExposure, uRainIntensity, ASHFOX_WET_DRY_CUTOFF) * (1.0 - fallMask) * (1.0 - isVert);
  if (rainMask > 0.001) {
    float ripT = uAshfoxRippleTime > 0.0 ? uAshfoxRippleTime : uTime;
    vec3 rainRipN = ashfoxWetRippleNormal(worldXZ * 0.85, ripT, uRainIntensity, vec2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
    N = normalize(mix(N, rainRipN, clamp(rainMask * 0.48, 0.0, 0.48)));
  }

  vec2 refrOffset = N.xz * (0.028 * max(uRefraction, 0.0) * mix(1.0, 0.75, fallMask));
  vec2 refrUv = clamp(screenUv + refrOffset, vec2(0.002), vec2(0.998));
  float safeSceneZ = centerSceneZ;
  vec2 safeRefrUv = screenUv;
  if (uHasSceneDepth > 0.5) {
    float refrSceneZ = linearizeSceneDepth(texture2D(uSceneDepthMap, refrUv).r);
    if (refrSceneZ >= vViewZ - 0.015) {
      safeSceneZ = refrSceneZ;
      safeRefrUv = refrUv;
    }
  }
  float rayDepth = uHasSceneDepth > 0.5 ? clamp(safeSceneZ - vViewZ, 0.0, 48.0) : depth;
  float optDepth = uHasSceneDepth > 0.5 ? mix(depth, rayDepth, 0.68) : depth;
  float clarity = clamp(uClarity, 0.05, 0.99);

  float marine = clamp(vMarine, 0.0, 1.0);
  float skyAccess = clamp(vSkyAccess, 0.03, 1.0);
  vec3 sunIrrad = ashfoxSunIrradiance(uSunColor, L.y) * skyAccess;
  float rainOvercast = clamp(uRainIntensity * 0.55 + uWetness * 0.15, 0.0, 0.65);
  float daylightScale = mix(0.35, 1.0, clamp(uDaylight, 0.0, 1.0));
  vec3 skyIrradBase = length(uSkyIrradiance) > 0.001 ? uSkyIrradiance : mix(uHorizonColor, uSkyColor, 0.5);
  vec3 ambientIrrad = skyIrradBase * skyAccess * daylightScale * (1.0 - rainOvercast * 0.35);
  vec3 waterIrrad = ashfoxWaterIrradiance(ambientIrrad, sunIrrad * (1.0 - rainOvercast * 0.65), L.y);
  vec3 extinction = uUseResolvedExtinction > 0.5
    ? mix(uWaterShoreAbsorbCoeff, uWaterAbsorbCoeff, marine)
    : ashfoxWaterExtinction(uWaterAbsorbCoeff, vec3(ASHFOX_WATER_MARINE_EXTINCTION_RGB), marine, clarity);
  vec3 transmit = ashfoxBeerLambert(extinction, optDepth);
  vec3 inScatter = ashfoxWaterInScatter(uWaterShallowCol, uWaterDeepCol, waterIrrad, transmit);
  vec3 body = inScatter;
  if (uHasSceneDepth > 0.5) {
    body = ashfoxBeerLambertBody(texture2D(uSceneColorMap, safeRefrUv).rgb, inScatter, transmit);
  }

  float caustics = 0.0;
  if (depth <= 6.5 && distNormFade >= 0.05) {
    vec3 viewRay = dist > 0.001 ? (vWorldPos - cameraPosition) / dist : vec3(0.0, -1.0, 0.0);
    vec3 bedWorldPos = vWorldPos + viewRay * rayDepth;
    float causticGain = max(uCausticsStrength, 0.0) / ASHFOX_DEFAULT_CAUSTICS_STRENGTH;
    caustics = ashfoxWaterCaustics(bedWorldPos.xz, t, causticGain, optDepth) * (1.0 - fallMask);
    body += sunIrrad * transmit * caustics;
  }

  float sssWeight = clamp(vWaveCrest * 0.75 + crestMask * 0.95 + fallMask * 0.45, 0.0, 1.2);
  body += ashfoxWaterSss(V, L, sunIrrad, uWaterSssTint, sssWeight * (0.35 + 0.65 * clarity));

  float reflAccess = smoothstep(0.18, 0.35, skyAccess) * step(0.25, skyAccess);
  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.03);
  vec3 envRefl = sampleEnvReflection(R, L);
  float planarValid = (1.0 - smoothstep(ASHFOX_PLANAR_VALID_MIN_M, ASHFOX_PLANAR_VALID_MAX_M, abs(vWorldPos.y - uWaterY))) * (1.0 - fallMask) * reflAccess;
  float planarW = 0.0;
  vec3 refl = envRefl * reflAccess;
  if (uHasPlanarRefl > 0.5 && vReflCoord.w > 0.001 && planarValid > 0.005) {
    vec2 pUv = vReflCoord.xy / vReflCoord.w + N.xz * ASHFOX_PLANAR_REFL_DISTORT;
    vec2 inBounds = step(vec2(0.01), pUv) * step(pUv, vec2(0.99));
    float edgeFade = smoothstep(0.0, 0.08, pUv.x) * smoothstep(1.0, 0.92, pUv.x) * smoothstep(0.0, 0.08, pUv.y) * smoothstep(1.0, 0.92, pUv.y);
    vec3 pSample = texture2D(uPlanarReflMap, clamp(pUv, 0.002, 0.998)).rgb;
    planarW = edgeFade * inBounds.x * inBounds.y * planarValid * 0.88;
    refl = mix(envRefl, pSample, planarW) * reflAccess;
  }

  float fresnel = ashfoxSchlickFresnel(dot(N, V), ASHFOX_FRESNEL_F0, ASHFOX_FRESNEL_MAX);
  float reflWeight = fresnel * reflAccess;
  float surfaceAlpha = ashfoxWaterSurfaceAlpha(transmit, reflWeight, ASHFOX_WATER_MIN_ALPHA);
  vec3 col = ashfoxWaterComposite(body, refl, transmit, reflWeight, surfaceAlpha, uHasSceneDepth);

  float spec = ashfoxGgxToksvigSpec(N, V, L, ASHFOX_WATER_ROUGHNESS, dist, vec2(ASHFOX_TOKSVIG_DIST_M, ASHFOX_TOKSVIG_ROUGHNESS_GAIN));
  col += sunIrrad * spec * fresnel;

  float foamBandM = max(uFoamBandWidthM > 0.001 ? uFoamBandWidthM : ASHFOX_CONTACT_FOAM_DEPTH_M, 0.02);
  float persistScale = clamp(uFoamPersistenceS / 1.8, 0.25, 2.5);
  float shoreDrift = 1.0 / persistScale;
  float contactBand = uHasSceneDepth > 0.5 ? (1.0 - smoothstep(0.0, foamBandM, rayDepth)) : (1.0 - smoothstep(0.0, foamBandM * (0.22 / 0.38), depth));
  float shoreN1 = ashfoxValueNoise(worldXZ * 4.5 + vec2(t * 0.28, -t * 0.21) * shoreDrift);
  float shoreN2 = ashfoxValueNoise(worldXZ * 11.5 - vec2(t * 0.38, t * 0.31) * shoreDrift);
  float persistBoost = clamp((persistScale - 1.0) * 0.14, -0.12, 0.22);
  float contactFoam = contactBand * smoothstep(0.42 - persistBoost, 0.84 - persistBoost * 0.5, shoreN1 * 0.52 + shoreN2 * 0.48 + (1.0 - smoothstep(0.0, foamBandM * (0.12 / 0.38), rayDepth)) * 0.38);

  float surfSlope = length(surfN.xz) / max(abs(surfN.y), 0.001);
  float rapidGate = max(smoothstep(ASHFOX_RAPIDS_SLOPE_MIN, ASHFOX_RAPIDS_SLOPE_MAX, surfSlope), smoothstep(ASHFOX_RAPIDS_FLOW_MIN, ASHFOX_RAPIDS_FLOW_MAX, flowSpd));
  float rapidCell = mix(ashfoxValueNoise(worldXZ * ASHFOX_RAPIDS_MACRO_FREQ - vFlow * (p0 * 2.4)), ashfoxValueNoise((worldXZ + vec2(3.7, 5.1)) * ASHFOX_RAPIDS_MACRO_FREQ - vFlow * (p1 * 2.4)), pBlend);
  float rapidsFoam = rapidGate * (1.0 - fallMask) * smoothstep(ASHFOX_RAPIDS_THRESHOLD_MIN, ASHFOX_RAPIDS_THRESHOLD_MAX, rapidCell * 0.65 + shoreN2 * 0.35);

  vec2 flowUv = vec2(vUv.x * ASHFOX_WATER_UV_METRES * 1.35, fallUvY / (0.85 + 0.25 * gravStretch) - t * 2.15);
  float wispMacro = fbm2(flowUv * vec2(1.4, 0.42));
  float wispFine = fbm2(flowUv * vec2(3.8, 0.85) + vec2(wispMacro * 0.9, -t * 0.65));
  float streakField = wispMacro * 0.52 + wispFine * 0.48;
  float fallFoam = fallMask * smoothstep(0.56, 0.86, streakField);
  float crestFoam = crestMask * smoothstep(0.46, 0.82, wispFine * 0.62 + shoreN1 * 0.38);
  float boilField = fbm2(worldXZ * 2.8 - vFlow * (t * 0.6) + vec2(0.0, -t * 1.4));
  float impactFoam = impactMask * smoothstep(0.42, 0.82, boilField * 0.65 + shoreN2 * 0.35);

  float isFoamSurf = step(1.5, uFoamStyle) * step(uFoamStyle, 2.5);
  float isFoamRapids = step(2.5, uFoamStyle);
  float waveCapFoam = smoothstep(0.45 - isFoamSurf * 0.12, 0.92 - isFoamSurf * 0.12, vWaveCrest * max(marine, isFoamSurf * 0.65)) * smoothstep(0.45, 0.80, shoreN1) * (0.42 + isFoamSurf * 0.48 + isFoamRapids * 0.20);
  float foamScale = ashfoxWaterFoamScale(uFoamStyle, uFoamStrength, ASHFOX_DEFAULT_FOAM_STRENGTH);
  float surfaceFoam = ashfoxSurfaceFoamWeight(contactFoam, rapidsFoam, waveCapFoam, foamScale, uFoamStyle) * (0.35 + 0.65 * distNormFade);
  float cascadeFoamWeight = ashfoxCascadeFoamWeight(fallFoam, crestFoam, impactFoam, foamScale);
  float foamMix = clamp(max(surfaceFoam * 0.68, cascadeFoamWeight), 0.0, 0.68);
  col = mix(col, vec3(ASHFOX_FOAM_RGB), foamMix);
  float cascadeSheetAlpha = clamp(mix(ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX, cascadeFoamWeight / 0.30), ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX);
  float alpha = ashfoxWaterCompositeAlpha(mix(max(surfaceAlpha, surfaceFoam * 0.52), cascadeSheetAlpha, fallMask), uHasSceneDepth);

  if (uIsUnderwater > 0.001) {
    float cosThetaI = max(0.0, dot(-V, N));
    float winMask = smoothstep(ASHFOX_SNELL_CRIT_MIN, ASHFOX_SNELL_CRIT_MAX, cosThetaI);
    vec3 refrAirDir = dot(-V, -N) < -ASHFOX_SNELL_CRIT_COS ? normalize(refract(-V, -N, 1.333)) : normalize(vec3(-V.x, 0.05, -V.z));
    vec3 winSky = sampleSkyFallback(refrAirDir, L);
    vec3 tirCol = vec3(ASHFOX_UW_TINT_RGB) * 0.62 + body * 0.45;
    float uwRays = caustics * (max(uGodRayStrength, 0.0) / ASHFOX_DEFAULT_GOD_RAY_STRENGTH);
    vec3 uwSurfCol = mix(tirCol, winSky, winMask) + vec3(ASHFOX_UW_TINT_RGB) * sunIrrad * uwRays * (0.35 + 0.65 * winMask);
    vec3 uwAtten = exp(-dist * vec3(ASHFOX_UW_EXT_RGB) * mix(1.4, 0.6, clamp(uUnderwaterClarity, 0.05, 0.99)));
    col = mix(col, mix(vec3(ASHFOX_UW_TINT_RGB), uwSurfCol, uwAtten), uIsUnderwater);
    alpha = mix(alpha, mix(0.94, 0.52, winMask), uIsUnderwater);
  } else {
    col = mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
  }

  gl_FragColor = vec4(softShoulderCap(col), alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
