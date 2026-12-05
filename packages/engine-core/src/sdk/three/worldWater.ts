/**
 * Single-authority Three.js AAA water shader: planar mirror reflection, shallow
 * Beer-Lambert riverbed optics, underwater Snell's window & god rays, distant
 * ocean Toksvig roughness filtering, and Rayleigh aerial horizon blend.
 */

import {
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
  formatShaderFloat,
} from '../../settings';

const T = WORLD_WATER_TUNING;
const A = WORLD_ATMO_TUNING;
const f = formatShaderFloat;
const FOAM_RGB = T.foamColor.map(f).join(', ');
const UW_TINT_RGB = T.underwaterTint.map(f).join(', ');
const UW_EXT_RGB = T.underwaterExtinction.map(f).join(', ');

export const WORLD_WATER_VERTEX_GLSL = /* glsl */ `
#ifndef USE_UV1
attribute vec2 uv1;
#endif
attribute float _water_depth;
uniform float uTime;
uniform float uFlowSpeed;
uniform float uWaveHeight;
uniform float uHasDepth;
uniform mat4 uReflMatrix;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
varying vec4 vReflCoord;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec3 wn = normalize(mat3(modelMatrix) * normal);
  float isTop = smoothstep(0.45, 0.85, abs(wn.y));
  float depth = uHasDepth > 0.5 ? max(_water_depth, 0.0) : 1.0;
  float shoreDamp = uHasDepth > 0.5 ? smoothstep(0.05, 0.65, depth) : 0.6;
  float t = uTime * max(uFlowSpeed, 0.0);
  float w1 = sin(wp.x * 1.9 + wp.z * 1.1 - t * 2.3 + cos(wp.z * 1.6 - wp.x * 0.8));
  float w2 = cos(wp.z * 2.5 - wp.x * 1.4 - t * 1.6);
  wp.y += (w1 * 0.6 + w2 * 0.4) * 0.026 * max(uWaveHeight, 0.0) * shoreDamp * isTop;
  vWorldPos = wp.xyz;
  vWorldNormal = wn;
  vUv = uv;
  vFlow = uv1;
  vDepth = _water_depth;
  vReflCoord = uReflMatrix * wp;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`.trim();

export const WORLD_WATER_FRAGMENT_GLSL = /* glsl */ `
uniform float uTime;
uniform float uFlowSpeed;
uniform float uClarity;
uniform float uWaveHeight;
uniform float uRefraction;
uniform float uFoamStrength;
uniform float uCausticsStrength;
uniform float uGodRayStrength;
uniform float uUnderwaterClarity;
uniform float uHasRippleMap;
uniform sampler2D uRippleMap;
uniform float uHasEnvMap;
uniform sampler2D uEnvMap;
uniform float uHasPlanarRefl;
uniform sampler2D uPlanarReflMap;
uniform float uWaterY;
uniform float uIsUnderwater;
uniform float uHasDepth;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uHorizonColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
varying vec4 vReflCoord;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float waveHeight(vec2 p) {
  vec2 pMacro = p * 0.55;
  vec2 warp = vec2(valueNoise(pMacro * 0.72), valueNoise(pMacro * 0.72 + vec2(7.3, 13.1))) * 0.85;
  vec2 rm = mat2(0.8, 0.6, -0.6, 0.8) * (pMacro + warp);
  float macro = valueNoise(rm * 1.45) * 0.62 + valueNoise(pMacro * 1.15 - warp * 0.5) * 0.38;
  vec2 pCap = p * 2.25 + warp * 0.65;
  vec2 rc = mat2(0.68, -0.73, 0.73, 0.68) * pCap;
  float cap = valueNoise(rc * 2.3) * 0.34 + valueNoise(pCap * 3.9 + vec2(3.1, -5.7)) * 0.18;
  return macro + cap;
}

vec2 procWaveGrad(vec2 p) {
  float eps = 0.07;
  float h0 = waveHeight(p);
  float hx = waveHeight(p + vec2(eps, 0.0));
  float hz = waveHeight(p + vec2(0.0, eps));
  return vec2(h0 - hx, h0 - hz) / eps;
}

void sampleFlowNormals(
  vec2 uvCoord,
  vec2 worldXZ,
  vec2 flowVec,
  float timeSec,
  out vec3 outSurfN,
  out vec3 outSparkleN
) {
  float speed = length(flowVec);
  float flowMix = smoothstep(0.02, 0.25, speed);
  vec2 flowDir = speed > 0.02 ? flowVec / speed : normalize(vec2(0.83, -0.56));
  vec2 flowPerp = vec2(-flowDir.y, flowDir.x);
  vec2 advVec = mix(flowDir * 0.24, flowVec, flowMix);
  float phase0 = fract(timeSec * ${f(T.flowPhaseRate)});
  float phase1 = fract(phase0 + 0.5);
  float blend = abs(2.0 * phase0 - 1.0);

  vec2 uvA = uvCoord - advVec * (phase0 * 0.85);
  vec2 uvB = uvCoord - advVec * (phase1 * 0.85) + vec2(0.37, 0.61);
  vec3 nA = uHasRippleMap > 0.5 ? texture2D(uRippleMap, uvA).xyz * 2.0 - 1.0 : vec3(sin(uvA.x * 12.0) * 0.1, sin(uvA.y * 12.0) * 0.1, 1.0);
  vec3 nB = uHasRippleMap > 0.5 ? texture2D(uRippleMap, uvB).xyz * 2.0 - 1.0 : vec3(cos(uvB.x * 11.0) * 0.1, cos(uvB.y * 11.0) * 0.1, 1.0);
  vec3 tNorm = normalize(mix(nA, nB, blend));

  float along = dot(worldXZ, flowDir);
  float across = dot(worldXZ, flowPerp);
  float kx = mix(1.0, ${f(T.flowAlongFreq)}, flowMix);
  float ky = mix(1.0, ${f(T.flowAcrossFreq)}, flowMix);
  float stride = mix(2.4, ${f(T.flowStrideMeters)}, flowMix);
  vec2 fA = vec2((along - phase0 * stride) * kx, across * ky);
  vec2 fB = vec2((along - phase1 * stride) * kx + 5.3, across * ky - 3.7);
  vec2 gFlow = mix(procWaveGrad(fA), procWaveGrad(fB), blend);
  vec2 procGrad = flowDir * (gFlow.x * kx) + flowPerp * (gFlow.y * ky);
  float capBoost = 1.0 + min(speed, 2.5) * 0.18;

  outSurfN = normalize(vec3(tNorm.x * 0.48 + procGrad.x * 0.16 * capBoost, 1.0, tNorm.y * 0.48 + procGrad.y * 0.16 * capBoost));
  outSparkleN = normalize(vec3(tNorm.x * 0.85 + procGrad.x * 0.30 * capBoost, 1.0, tNorm.y * 0.85 + procGrad.y * 0.30 * capBoost));
}

float flowStreakNoise(vec2 worldXZ, vec2 flowVec, float phase) {
  float speed = length(flowVec);
  vec2 flowDir = speed > 0.02 ? flowVec / speed : normalize(vec2(0.83, -0.56));
  vec2 flowPerp = vec2(-flowDir.y, flowDir.x);
  vec2 base = vec2(
    (dot(worldXZ, flowDir) - phase * ${f(T.flowStrideMeters)}) * ${f(T.streakAlongFreq)},
    dot(worldXZ, flowPerp) * ${f(T.streakAcrossFreq)}
  );
  float n0 = valueNoise(base);
  float n1 = valueNoise(base + vec2(0.65, 0.12));
  float n2 = valueNoise(base + vec2(1.3, -0.1));
  return (n0 + n1 + n2) / 3.0;
}

float causticPattern(vec2 p, float t) {
  vec2 q = mat2(0.8, -0.6, 0.6, 0.8) * p;
  float n1 = valueNoise(q * 2.6 + vec2(t * 0.55, -t * 0.42));
  float n2 = valueNoise(p * 3.1 - vec2(t * 0.48, t * 0.61) + n1 * 0.9);
  float ridge = 1.0 - clamp(abs(n1 - n2) * 2.4, 0.0, 1.0);
  return pow(ridge, 3.0);
}

vec3 sampleSkyFallback(vec3 reflDir, vec3 L) {
  float up = clamp(reflDir.y, 0.0, 1.0);
  vec3 skyBand = mix(uHorizonColor, uSkyColor, pow(up, 0.52));
  vec3 zenithBand = mix(skyBand, uSkyColor * 0.72, smoothstep(0.42, 0.95, up));
  vec3 horizonBand = mix(zenithBand, uHorizonColor * 1.05, exp(-up * 16.0) * 0.44);
  vec3 skyCol = mix(horizonBand, uHorizonColor * 0.44, smoothstep(0.0, -0.28, reflDir.y));
  float rDotL = max(dot(reflDir, L), 0.0);
  skyCol += uSunColor * (pow(rDotL, 12.0) * 0.25 + pow(rDotL, 72.0) * 0.55);
  if (uHasEnvMap > 0.5) {
    vec2 envUv = vec2(atan(reflDir.z, reflDir.x) / 6.2831853 + 0.5, asin(clamp(reflDir.y, -1.0, 1.0)) / 3.1415926 + 0.5);
    skyCol = mix(skyCol, texture2D(uEnvMap, envUv).rgb, 0.65);
  }
  return skyCol;
}

void main() {
  float depth = uHasDepth > 0.5 ? max(vDepth, 0.0) : 2.2;
  vec3 surfN = normalize(vWorldNormal);
  float isVertical = 1.0 - abs(surfN.y);
  vec2 worldXZ = vWorldPos.xz;
  float activeTime = uTime * max(uFlowSpeed, 0.0);
  float across = abs(surfN.x) > abs(surfN.z) ? vWorldPos.z : vWorldPos.x;
  vec2 fallUv = vec2(across * 1.5, vWorldPos.y * 0.6 - activeTime * 2.8);
  vec2 activeUv = mix(vUv, fallUv, isVertical);
  vec3 viewVec = cameraPosition - vWorldPos;
  float dist = length(viewVec);
  vec3 V = viewVec / max(dist, 0.0001);
  vec3 L = normalize(uSunDir);

  // Toksvig-style distance micro-normal attenuation to eliminate distant ocean pixel glitter
  float distNormFade = 1.0 / (1.0 + pow(dist / ${f(T.toksvigDistMeters)}, 1.35));
  vec3 rippleN;
  vec3 sparkleRippleN;
  sampleFlowNormals(activeUv, worldXZ, mix(vFlow, vec2(0.0, -2.2), isVertical), activeTime, rippleN, sparkleRippleN);
  rippleN = normalize(mix(vec3(0.0, 1.0, 0.0), rippleN, distNormFade));
  sparkleRippleN = normalize(mix(vec3(0.0, 1.0, 0.0), sparkleRippleN, distNormFade * distNormFade));

  float refrGain = mix(0.5, 1.45, clamp(uRefraction, 0.0, 2.0) * 0.5);
  vec3 refrRippleN = vec3(rippleN.x * refrGain, rippleN.y, rippleN.z * refrGain);
  vec3 slopeTiltedN = normalize(vec3(refrRippleN.x + surfN.x * 0.72, max(surfN.y, 0.25), refrRippleN.z + surfN.z * 0.72));
  vec3 slopeSparkleN = normalize(vec3(sparkleRippleN.x + surfN.x * 0.72, max(surfN.y, 0.25), sparkleRippleN.z + surfN.z * 0.72));
  float vertBlend = clamp(isVertical * 0.22, 0.0, 0.22);
  vec3 N = normalize(mix(slopeTiltedN, surfN, vertBlend));
  vec3 NSparkle = normalize(mix(slopeSparkleN, surfN, vertBlend));

  // 1. Beer-Lambert depth absorption in linear space: clear turquoise-emerald shallows -> deep navy/teal
  float uwClarity = clamp(uUnderwaterClarity, 0.0, 1.0);
  vec3 absorption = exp(-depth * mix(1.35, 0.58, uwClarity) * vec3(0.62, 0.18, 0.075));
  vec3 shallowCol = mix(vec3(0.015, 0.155, 0.15), vec3(0.038, 0.26, 0.21), clamp(1.0 - depth * 0.55, 0.0, 1.0));
  vec3 deepCol = vec3(0.003, 0.018, 0.058);
  vec3 bodyCol = mix(deepCol, shallowCol, absorption);

  // 2. Advected underwater shallow caustics & subtle volumetric sun-shafts (attenuated at distance)
  float flowSpd = length(vFlow);
  float p0 = fract(activeTime * ${f(T.flowPhaseRate)});
  float p1 = fract(p0 + 0.5);
  float pBlend = abs(2.0 * p0 - 1.0);
  float causticDistFade = smoothstep(110.0, 18.0, dist);
  float causticMask = smoothstep(3.4, 0.12, depth) * (1.0 - isVertical) * causticDistFade;
  float cVal = mix(
    causticPattern((worldXZ - vFlow * (p0 * 1.4)) * 0.45, activeTime),
    causticPattern((worldXZ - vFlow * (p1 * 1.4) + vec2(3.1, 4.7)) * 0.45, activeTime),
    pBlend
  );
  bodyCol += vec3(0.055, 0.14, 0.12) * cVal * causticMask * 0.72 * (max(uCausticsStrength, 0.0) / ${f(T.defaultCausticsStrength)});
  float godRayMask = smoothstep(3.6, 0.18, depth) * (1.0 - isVertical) * causticDistFade;
  float rayWave = pow(max(0.0, 0.5 + 0.5 * sin(dot(worldXZ, vec2(0.75, 0.55)) * 1.4 - activeTime * 0.7 + cVal * 2.2)), 2.5);
  bodyCol += vec3(0.045, 0.11, 0.105) * rayWave * godRayMask * (max(uGodRayStrength, 0.0) / ${f(T.defaultGodRayStrength)});

  // 3. Schlick Fresnel (F0 = 0.02) + Planar Mirror Reflection with clean sky/IBL fallback
  float NdotV = max(dot(N, V), 0.02);
  float effNdotV = mix(NdotV, max(NdotV, 0.42), isVertical);
  float fresnel = ${f(T.fresnelF0)} + (1.0 - ${f(T.fresnelF0)}) * pow(1.0 - effNdotV, 5.0);
  vec3 reflDir = normalize(reflect(-V, N));
  vec3 skyReflCol = sampleSkyFallback(reflDir, L);
  vec3 reflCol = skyReflCol;
  if (uHasPlanarRefl > 0.5 && vReflCoord.w > 0.001 && uIsUnderwater < 0.5) {
    vec2 projUv = vReflCoord.xy / vReflCoord.w;
    vec2 reflUv = clamp(projUv + vec2(N.x, N.z) * ${f(T.planarReflDistort)} * refrGain * distNormFade, vec2(0.002), vec2(0.998));
    vec3 planarCol = texture2D(uPlanarReflMap, reflUv).rgb;
    float planeMatch = 1.0 - smoothstep(${f(T.planarPlaneToleranceM)}, ${f(T.planarPlaneToleranceM * 3.0)}, abs(vWorldPos.y - uWaterY));
    float planarWeight = clamp(planeMatch * (1.0 - isVertical * 0.85), 0.0, 1.0);
    reflCol = mix(skyReflCol, planarCol, planarWeight);
  }

  float bodyAlpha = clamp(mix(0.08, 0.95, 1.0 - absorption.r) + (${f(T.defaultClarity)} - clamp(uClarity, 0.0, 1.0)) * 0.28, 0.06, 0.96);
  float reflWeight = clamp(fresnel * 0.96, 0.02, 0.96);
  float surfaceAlpha = clamp(bodyAlpha + reflWeight * (1.0 - bodyAlpha), 0.06, 0.98);
  vec3 litWater = (reflCol * reflWeight + bodyCol * bodyAlpha * (1.0 - reflWeight)) / max(surfaceAlpha, 0.001);

  // 4. Dual-lobe GGX sun reflection with Toksvig distance roughness widening (0.035 near -> smooth far)
  vec3 H = normalize(V + L);
  float rVar = (1.0 - distNormFade) * ${f(T.toksvigRoughnessGain)};
  float rBroad = clamp(0.14 + rVar * 0.65, 0.14, 0.42);
  float a2Broad = rBroad * rBroad;
  float nh1 = max(dot(N, H), 0.0);
  float d1 = nh1 * nh1 * (a2Broad - 1.0) + 1.0;
  float specBroad = a2Broad / max(3.14159 * d1 * d1, 0.0005);

  float rSparkle = clamp(0.035 + rVar, 0.035, 0.34);
  float a2Sparkle = rSparkle * rSparkle;
  float nh2 = max(dot(NSparkle, H), 0.0);
  float d2 = nh2 * nh2 * (a2Sparkle - 1.0) + 1.0;
  float specSparkle = a2Sparkle / max(3.14159 * d2 * d2, 0.0002);
  litWater += uSunColor * (specBroad * max(dot(N, L), 0.0) * 0.14 + specSparkle * max(dot(NSparkle, L), 0.0) * 0.48) * (0.25 + 0.75 * distNormFade);

  // 5. Anisotropic flow streaks, steep-rapids foam, narrow shoreline lace, and waterfall foam
  float sA = flowStreakNoise(worldXZ, vFlow, p0);
  float sB = flowStreakNoise(worldXZ + vec2(4.1, -2.9), vFlow, p1);
  float streakRaw = mix(sA, sB, pBlend);
  float streaks = smoothstep(0.54, 0.84, streakRaw) * smoothstep(0.05, 0.35, flowSpd) * (1.0 - isVertical) * distNormFade;
  litWater += mix(uHorizonColor, vec3(0.65, 0.82, 0.92), 0.5) * streaks * ${f(T.streakHighlightGain)};

  float fallMask = smoothstep(${f(T.fallVertMin)}, ${f(T.fallVertMax)}, isVertical);
  float surfSlope = length(surfN.xz) / max(abs(surfN.y), 0.001);
  float rapidGate = max(
    smoothstep(${f(T.rapidsSlopeMin)}, ${f(T.rapidsSlopeMax)}, surfSlope),
    smoothstep(${f(T.rapidsFlowMin)}, ${f(T.rapidsFlowMax)}, flowSpd)
  );
  float rapidIntensity = rapidGate * (1.0 - fallMask);
  float rapidCell = mix(
    valueNoise(worldXZ * ${f(T.rapidsMacroFreq)} - vFlow * (p0 * 2.4)),
    valueNoise((worldXZ + vec2(3.7, 5.1)) * ${f(T.rapidsMacroFreq)} - vFlow * (p1 * 2.4)),
    pBlend
  );
  float rapidFine = valueNoise(worldXZ * ${f(T.rapidsDetailFreq)} - vFlow * (p0 * 3.1));
  float rapidsFoam = rapidIntensity * smoothstep(${f(T.rapidsThresholdMin)}, ${f(T.rapidsThresholdMax)}, rapidCell * 0.65 + rapidFine * 0.35);

  float shoreBand = 1.0 - smoothstep(0.0, ${f(T.shoreFoamMaxDepth)}, depth);
  float shoreN1 = valueNoise(worldXZ * ${f(T.shoreMacroFreq)} + vec2(activeTime * 0.22, -activeTime * 0.18));
  float shoreN2 = valueNoise(worldXZ * ${f(T.shoreDetailFreq)} - vec2(activeTime * 0.34, activeTime * 0.27));
  float shoreLace = shoreN1 * 0.52 + shoreN2 * 0.48;
  float shorePulse = ${f(T.shorePulseAmp)} * sin(activeTime * 1.9 + shoreN1 * 5.0);
  float shoreEdge = (1.0 - clamp(depth / ${f(T.shoreFoamMaxDepth)}, 0.0, 1.0)) * ${f(T.shoreEdgeBias)};
  float shoreCalmGate = (flowSpd < 0.25 && uWaveHeight < 0.4) ? 0.0 : 1.0;
  float shoreFoam = shoreCalmGate * shoreBand * smoothstep(0.64, 0.90, shoreLace + shoreEdge + shorePulse);

  float fallWave = smoothstep(0.35, 0.86, sin(fallUv.y * 8.0 + shoreN1 * 3.0) * 0.5 + 0.5);
  float fallFoam = fallMask * (${f(T.fallBaseWeight)} + ${f(T.fallStreakWeight)} * fallWave * shoreN2) * 0.45;
  float foamScale = max(uFoamStrength, 0.0) / ${f(T.defaultFoamStrength)};
  float foam = clamp(max(max(shoreFoam, rapidsFoam), fallFoam) * foamScale, 0.0, 1.0) * (0.25 + 0.75 * distNormFade);
  vec3 finalCol = mix(litWater, vec3(${FOAM_RGB}), foam * ${f(T.peakFoamOpacity)});
  float alpha = mix(max(surfaceAlpha, foam * ${f(T.foamAlphaBoostMax)}), clamp(0.68 + foam * 0.14, 0.68, 0.82), fallMask);

  // 6. Underwater camera optics: Snell's window (~48.6 deg), total internal reflection & god rays
  if (uIsUnderwater > 0.001) {
    float cosThetaI = max(0.0, dot(-V, N));
    float winMask = smoothstep(${f(T.snellCritCos - 0.05)}, ${f(T.snellCritCos + 0.05)}, cosThetaI);
    vec3 refrDir = dot(-V, -N) < -${f(T.snellCritCos)} ? normalize(refract(-V, -N, 1.333)) : normalize(vec3(-V.x, 0.05, -V.z));
    vec3 winSky = sampleSkyFallback(refrDir, L);
    vec3 tirCol = vec3(${UW_TINT_RGB}) * 0.62 + bodyCol * 0.45;
    float uwRays = (cVal * 0.72 + rayWave * 0.58) * (max(uGodRayStrength, 0.0) / ${f(T.defaultGodRayStrength)});
    vec3 uwSurfCol = mix(tirCol, winSky, winMask) + vec3(0.06, 0.19, 0.22) * uwRays * (0.35 + 0.65 * winMask);
    vec3 uwAtten = exp(-dist * vec3(${UW_EXT_RGB}) * mix(1.4, 0.6, uwClarity));
    vec3 uwFinal = mix(vec3(${UW_TINT_RGB}), uwSurfCol, uwAtten);
    finalCol = mix(finalCol, uwFinal, uIsUnderwater);
    alpha = mix(alpha, mix(0.94, 0.52, winMask), uIsUnderwater);
  } else {
    // 7. Rayleigh aerial haze & distant ocean horizon blend matching atmoTuning.ts
    vec3 aerialDir = -V;
    float fgClear = smoothstep(${f(A.aerialNearMeters)}, ${f(A.aerialMidMeters)}, dist);
    float farMix = smoothstep(${f(A.aerialMidMeters)}, ${f(A.aerialFarMeters)}, dist);
    float rayleighT = clamp(1.0 - exp(-max(dist - ${f(A.aerialNearMeters)}, 0.0) * max(uFogDensity, 0.0) * 1.15), 0.0, 0.88) * fgClear * ${f(A.aerialRayleighGain)};
    vec3 midSteel = mix(uSkyColor * 1.12, mix(vec3(0.46, 0.62, 0.82), uHorizonColor, 0.28), 0.54);
    vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), uHorizonColor, 0.65), uFogColor, 0.42);
    vec3 scatterCol = mix(midSteel, farHaze, farMix);
    float mieDot = max(dot(aerialDir, L), 0.0);
    float miePhase = pow(mieDot, 4.0) * 0.42 + pow(mieDot, 24.0) * 0.38;
    scatterCol += uSunColor * miePhase * ${f(A.aerialMieGain)} * farMix;
    float expFog = 1.0 - exp(-pow(dist * max(uFogDensity, 0.0), 2.0));
    float totalAerial = clamp(max(rayleighT, expFog), 0.0, 0.96);
    finalCol = mix(finalCol, scatterCol, totalAerial);
  }

  gl_FragColor = vec4(finalCol, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`.trim();

export const THREE_WORLD_WATER_TYPES = [
  'export interface AshfoxExportedWaterConfig { readonly flowSpeed?: number; readonly clarity?: number; readonly waveHeight?: number; readonly refraction?: number; readonly foamStrength?: number; readonly causticsStrength?: number; readonly godRayStrength?: number; readonly underwaterClarity?: number; }',
].join('\n');

export const THREE_WORLD_WATER_HELPERS = [
  `const ASHFOX_WATER_VERTEX = ${JSON.stringify(WORLD_WATER_VERTEX_GLSL)};`,
  `const ASHFOX_WATER_FRAGMENT = ${JSON.stringify(WORLD_WATER_FRAGMENT_GLSL)};`,
  `const ASHFOX_WATER_DEFAULTS = ${JSON.stringify(DEFAULT_ASHFOX_SETTINGS.water)};`,
  'function extractWaterRippleMap(meshes: Set<THREE.Mesh>): THREE.Texture | null {',
  '  for (const mesh of meshes) {',
  '    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];',
  '    for (const m of mats) { const std = m as THREE.MeshStandardMaterial; if (std?.normalMap) return std.normalMap; }',
  '  }',
  '  return null;',
  '}',
  'function extractWaterEnvMap(meshes: Set<THREE.Mesh>): THREE.Texture | null {',
  '  for (const mesh of meshes) {',
  '    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];',
  '    for (const m of mats) { const std = m as THREE.MeshStandardMaterial; if (std?.envMap) return std.envMap; }',
  '  }',
  '  return null;',
  '}',
  'function applyWaterEnvMap(uniforms: Record<string, THREE.IUniform>, envMap?: THREE.Texture | null): void {',
  '  const isEquirect = Boolean(envMap && envMap.mapping === THREE.EquirectangularReflectionMapping);',
  '  uniforms.uEnvMap!.value = isEquirect ? envMap : null;',
  '  uniforms.uHasEnvMap!.value = isEquirect ? 1 : 0;',
  '}',
  'export function updateAshfoxWaterEnv(material: THREE.ShaderMaterial, envMap?: THREE.Texture | null): void {',
  '  applyWaterEnvMap(material.uniforms, envMap);',
  '}',
  'function applyWaterUniformConfig(uniforms: Record<string, THREE.IUniform>, cfg?: AshfoxExportedWaterConfig): void {',
  '  uniforms.uFlowSpeed!.value = typeof cfg?.flowSpeed === "number" ? cfg.flowSpeed : ASHFOX_WATER_DEFAULTS.flowSpeed;',
  '  uniforms.uClarity!.value = typeof cfg?.clarity === "number" ? cfg.clarity : ASHFOX_WATER_DEFAULTS.clarity;',
  '  uniforms.uWaveHeight!.value = typeof cfg?.waveHeight === "number" ? cfg.waveHeight : ASHFOX_WATER_DEFAULTS.waveHeight;',
  '  uniforms.uRefraction!.value = typeof cfg?.refraction === "number" ? cfg.refraction : ASHFOX_WATER_DEFAULTS.refraction;',
  '  uniforms.uFoamStrength!.value = typeof cfg?.foamStrength === "number" ? cfg.foamStrength : ASHFOX_WATER_DEFAULTS.foamStrength;',
  '  uniforms.uCausticsStrength!.value = typeof cfg?.causticsStrength === "number" ? cfg.causticsStrength : ASHFOX_WATER_DEFAULTS.causticsStrength;',
  '  uniforms.uGodRayStrength!.value = typeof cfg?.godRayStrength === "number" ? cfg.godRayStrength : ASHFOX_WATER_DEFAULTS.godRayStrength;',
  '  uniforms.uUnderwaterClarity!.value = typeof cfg?.underwaterClarity === "number" ? cfg.underwaterClarity : ASHFOX_WATER_DEFAULTS.underwaterClarity;',
  '}',
  'function createAshfoxWaterMaterial(meshes: Set<THREE.Mesh>, cfg?: AshfoxExportedWaterConfig): THREE.ShaderMaterial {',
  '  const ripple = extractWaterRippleMap(meshes);',
  '  const hasDepth = [...meshes].some((m) => Boolean(m.geometry?.getAttribute("_water_depth")));',
  '  const mat = new THREE.ShaderMaterial({',
  '    vertexShader: ASHFOX_WATER_VERTEX,',
  '    fragmentShader: ASHFOX_WATER_FRAGMENT,',
  '    transparent: true,',
  '    depthWrite: false,',
  '    side: THREE.DoubleSide,',
  '    uniforms: {',
  '      uTime: { value: 0 },',
  '      uFlowSpeed: { value: ASHFOX_WATER_DEFAULTS.flowSpeed },',
  '      uClarity: { value: ASHFOX_WATER_DEFAULTS.clarity },',
  '      uWaveHeight: { value: ASHFOX_WATER_DEFAULTS.waveHeight },',
  '      uRefraction: { value: ASHFOX_WATER_DEFAULTS.refraction },',
  '      uFoamStrength: { value: ASHFOX_WATER_DEFAULTS.foamStrength },',
  '      uCausticsStrength: { value: ASHFOX_WATER_DEFAULTS.causticsStrength },',
  '      uGodRayStrength: { value: ASHFOX_WATER_DEFAULTS.godRayStrength },',
  '      uUnderwaterClarity: { value: ASHFOX_WATER_DEFAULTS.underwaterClarity },',
  '      uHasRippleMap: { value: ripple ? 1 : 0 },',
  '      uRippleMap: { value: ripple },',
  '      uHasEnvMap: { value: 0 },',
  '      uEnvMap: { value: null },',
  '      uHasPlanarRefl: { value: 0 },',
  '      uPlanarReflMap: { value: null },',
  '      uReflMatrix: { value: new THREE.Matrix4() },',
  '      uWaterY: { value: 0 },',
  '      uIsUnderwater: { value: 0 },',
  '      uHasDepth: { value: hasDepth ? 1 : 0 },',
  '      uSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },',
  '      uSunColor: { value: new THREE.Color(1.0, 0.96, 0.88) },',
  '      uSkyColor: { value: new THREE.Color("#5c93d4") },',
  '      uHorizonColor: { value: new THREE.Color("#c6dff4") },',
  '      uFogColor: { value: new THREE.Color("#cfe4f7") },',
  '      uFogDensity: { value: 0.0012 },',
  '    },',
  '  });',
  '  applyWaterUniformConfig(mat.uniforms, cfg);',
  '  applyWaterEnvMap(mat.uniforms, extractWaterEnvMap(meshes));',
  '  return mat;',
  '}',
].join('\n');
