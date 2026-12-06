/**
 * AAA Three.js water GLSL sources: 4-wave Gerstner swells, depth-gated screen-space
 * refraction, dual-path Beer-Lambert + 3D seabed caustics + backlit SSS, hardware-depth
 * contact foam, elevation-gated planar reflection, and gravity-accelerated cascades.
 */

import { WORLD_ATMO_TUNING, WORLD_WATER_TUNING, formatShaderFloat } from '../../settings';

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
attribute vec3 _water_cascade;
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
varying vec3 vCascade;
varying float vViewZ;
varying float vWaveCrest;
varying vec4 vReflCoord;

vec3 addGerstnerWave(vec2 xz, vec2 dir, float wl, float steep, float amp, float t, inout vec3 dX, inout vec3 dZ) {
  float k = 6.2831853 / wl;
  float c = sqrt(9.81 / k);
  float phase = k * (dot(dir, xz) - c * t);
  float sn = sin(phase);
  float cs = cos(phase);
  float q = steep / max(k * amp, 0.001);
  vec3 disp = vec3(dir.x * (q * amp) * cs, amp * sn, dir.y * (q * amp) * cs);
  float wa = k * amp;
  dX += vec3(-dir.x * dir.x * wa * sn * q, dir.x * wa * cs, -dir.x * dir.y * wa * sn * q);
  dZ += vec3(-dir.x * dir.y * wa * sn * q, dir.y * wa * cs, -dir.y * dir.y * wa * sn * q);
  return disp;
}

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec3 wn = normalize(mat3(modelMatrix) * normal);
  float isTop = smoothstep(0.55, 0.88, abs(wn.y));
  float depth = uHasDepth > 0.5 ? max(_water_depth, 0.0) : 1.0;
  float shoreDamp = uHasDepth > 0.5 ? smoothstep(0.15, 0.95, depth) : 0.7;
  float riverDamp = 1.0 - smoothstep(0.18, 0.65, length(uv1));
  float cascMask = clamp(max(_water_cascade.x, _water_cascade.y), 0.0, 1.0);
  float waveMask = isTop * shoreDamp * riverDamp * (1.0 - cascMask) * max(uWaveHeight, 0.0);
  float t = uTime * max(uFlowSpeed, 0.0);

  vec3 dX = vec3(1.0, 0.0, 0.0);
  vec3 dZ = vec3(0.0, 0.0, 1.0);
  vec3 disp = vec3(0.0);
  if (waveMask > 0.002) {
    float baseAmp = 0.032 * waveMask;
    disp += addGerstnerWave(wp.xz, normalize(vec2(0.86, 0.51)), 11.5, 0.22, baseAmp * 0.45, t, dX, dZ);
    disp += addGerstnerWave(wp.xz, normalize(vec2(0.42, -0.91)), 6.8, 0.18, baseAmp * 0.28, t * 1.15, dX, dZ);
    disp += addGerstnerWave(wp.xz, normalize(vec2(-0.77, 0.64)), 4.1, 0.14, baseAmp * 0.17, t * 1.32, dX, dZ);
    disp += addGerstnerWave(wp.xz, normalize(vec2(0.19, 0.98)), 2.5, 0.10, baseAmp * 0.10, t * 1.48, dX, dZ);
    wp.xyz += disp;
    vec3 gNorm = normalize(cross(dZ, dX));
    wn = normalize(mix(wn, gNorm * (wn.y < 0.0 ? -1.0 : 1.0), clamp(waveMask * 0.85, 0.0, 0.85)));
  }

  vWaveCrest = clamp(disp.y / max(0.032 * max(uWaveHeight, 0.001), 0.001), 0.0, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = wn;
  vUv = uv;
  vFlow = uv1;
  vDepth = _water_depth;
  vCascade = _water_cascade;
  vec4 viewPos = viewMatrix * wp;
  vViewZ = max(-viewPos.z, 0.001);
  vReflCoord = uReflMatrix * wp;
  gl_Position = projectionMatrix * viewPos;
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
uniform float uHasSceneDepth;
uniform sampler2D uSceneColorMap;
uniform sampler2D uSceneDepthMap;
uniform float uCameraNear;
uniform float uCameraFar;
uniform vec2 uResolution;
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
varying vec3 vCascade;
varying float vViewZ;
varying float vWaveCrest;
varying vec4 vReflCoord;

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float vNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
    u.y
  );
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
  float hL = vNoise(uv * 8.0 + vec2(-0.08, 0.0));
  float hR = vNoise(uv * 8.0 + vec2(0.08, 0.0));
  float hD = vNoise(uv * 8.0 + vec2(0.0, -0.08));
  float hU = vNoise(uv * 8.0 + vec2(0.0, 0.08));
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

float causticPattern(vec2 xz, float t) {
  float a = sin(xz.x * 2.1 + t * 1.45 + cos(xz.y * 1.7 - t * 0.9));
  float b = cos(xz.y * 2.3 - t * 1.15 + sin(xz.x * 1.9 + t * 0.8));
  float p = 1.0 - abs(a + b) * 0.5;
  return pow(clamp(p, 0.0, 1.0), 4.0);
}

vec3 softShoulderCap(vec3 col) {
  float lum = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  float knee = 0.78;
  float cap = ${f(T.bloomSafeMaxLum)};
  if (lum <= knee) return col;
  float excess = lum - knee;
  float span = cap - knee;
  float compressed = knee + span * (excess / (excess + span));
  return col * (compressed / lum);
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
  float fallMask = clamp(max(vCascade.y, smoothstep(${f(T.fallVertMin)}, ${f(T.fallVertMax)}, isVert)), 0.0, 1.0);
  float impactMask = clamp(vCascade.z, 0.0, 1.0);

  float flowSpd = length(vFlow);
  float depth = uHasDepth > 0.5 ? max(vDepth, 0.0) : 2.5;
  float t = uTime * max(uFlowSpeed, 0.0);
  float phaseRate = ${f(T.flowPhaseRate)};
  float p0 = fract(t * phaseRate);
  float p1 = fract(p0 + 0.5);
  float pBlend = abs(p0 * 2.0 - 1.0);

  float distNormFade = 1.0 - smoothstep(${f(T.toksvigDistMeters)}, ${f(T.toksvigDistMeters * 5.0)}, dist);
  vec2 worldXZ = vWorldPos.xz;
  float fallUvY = vUv.y * ${f(T.uvMetres)};
  vec2 baseUv = mix(worldXZ / ${f(T.uvMetres)}, vec2(vUv.x, fallUvY / ${f(T.uvMetres)}), step(0.35, isVert));
  vec2 flowOffset0 = vFlow * (p0 * 0.55);
  vec2 flowOffset1 = vFlow * (p1 * 0.55);
  float waveAmp = max(uWaveHeight, 0.0) * (1.0 - fallMask * 0.35);
  float gain = (0.36 + 0.64 * distNormFade) * waveAmp;
  vec3 nA = sampleRipple(baseUv * 1.45 - flowOffset0 + vec2(t * 0.015, -t * 0.011), gain);
  vec3 nB = sampleRipple(baseUv * 1.85 - flowOffset1 + vec2(-t * 0.013, t * 0.018) + vec2(0.37, 0.61), gain);
  vec3 tangN = normalize(mix(nA, nB, pBlend));

  vec3 N = surfN;
  if (isVert < 0.35) {
    vec3 upRef = abs(surfN.z) < 0.95 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 Tvec = normalize(cross(upRef, surfN));
    vec3 Bvec = cross(surfN, Tvec);
    N = normalize(Tvec * tangN.x + surfN * tangN.y + Bvec * tangN.z);
  } else {
    N = normalize(surfN + vec3(tangN.x, 0.0, tangN.z) * 0.25);
  }

  vec2 refrOffset = N.xz * (0.028 * max(uRefraction, 0.0) * (1.0 - fallMask));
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

  vec3 shallowTurquoise = vec3(0.06, 0.44, 0.50);
  vec3 deepCobalt = vec3(0.014, 0.092, 0.235);
  vec3 bodyAbsorb = exp(-optDepth * vec3(0.56, 0.17, 0.095) * (1.35 - clarity * 0.85));
  vec3 body = mix(deepCobalt, shallowTurquoise, clamp(bodyAbsorb.g, 0.0, 1.0));
  if (uHasSceneDepth > 0.5) {
    vec3 sceneBg = texture2D(uSceneColorMap, safeRefrUv).rgb;
    body = mix(body, sceneBg * bodyAbsorb, clamp(exp(-optDepth * (0.48 - clarity * 0.34)), 0.06, 0.94));
  }

  float sunH = max(dot(L, vec3(0.0, 1.0, 0.0)), 0.05);
  vec3 viewRay = dist > 0.001 ? (vWorldPos - cameraPosition) / dist : vec3(0.0, -1.0, 0.0);
  vec3 bedWorldPos = vWorldPos + viewRay * rayDepth;
  float c0 = causticPattern(bedWorldPos.xz * 0.72 + vec2(t * 0.09, 0.0), t);
  float c1 = causticPattern(bedWorldPos.xz * 1.15 - vec2(0.0, t * 0.11), t * 1.12);
  float caustics = (c0 * 0.58 + c1 * 0.42) * exp(-optDepth * 0.42) * sunH * (1.0 - fallMask);
  float causticGain = max(uCausticsStrength, 0.0) / ${f(T.defaultCausticsStrength)};
  body += vec3(0.16, 0.42, 0.46) * caustics * causticGain * 0.52;

  float hgForward = pow(max(dot(-V, L), 0.0), 4.0) * 0.68 + pow(max(dot(-V, normalize(L + vec3(0.0, 0.35, 0.0))), 0.0), 2.5) * 0.32;
  float sssWeight = clamp(vWaveCrest * 0.75 + crestMask * 0.95 + fallMask * 0.45, 0.0, 1.2);
  body += vec3(0.08, 0.62, 0.66) * uSunColor * hgForward * sssWeight * (0.35 + 0.65 * clarity);

  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.03);
  vec3 envRefl = sampleEnvReflection(R, L);
  float planarValid = (1.0 - smoothstep(${f(T.planarValidMinM)}, ${f(T.planarValidMaxM)}, abs(vWorldPos.y - uWaterY))) * (1.0 - fallMask);
  float planarW = 0.0;
  vec3 refl = envRefl;
  if (uHasPlanarRefl > 0.5 && vReflCoord.w > 0.001 && planarValid > 0.005) {
    vec2 pUv = vReflCoord.xy / vReflCoord.w + N.xz * ${f(T.planarReflDistort)};
    vec2 inBounds = step(vec2(0.01), pUv) * step(pUv, vec2(0.99));
    float edgeFade = smoothstep(0.0, 0.08, pUv.x) * smoothstep(1.0, 0.92, pUv.x) * smoothstep(0.0, 0.08, pUv.y) * smoothstep(1.0, 0.92, pUv.y);
    vec3 pSample = texture2D(uPlanarReflMap, clamp(pUv, 0.002, 0.998)).rgb;
    planarW = edgeFade * inBounds.x * inBounds.y * planarValid * 0.88;
    refl = mix(envRefl, pSample, planarW);
  }

  float fresnel = clamp(${f(T.fresnelF0)} + (1.0 - ${f(T.fresnelF0)}) * pow(1.0 - max(dot(N, V), 0.0), 5.0), 0.02, 0.94);
  float grazingBias = clamp(dot(N, V) * 1.15, 0.25, 1.0);
  float surfaceAlpha = clamp(1.0 - exp(-optDepth * (0.98 - clarity * 0.56)) * grazingBias + fresnel * 0.34, 0.38, 0.97);
  vec3 col = mix(body, refl, fresnel * 0.72);

  vec3 H = normalize(L + V);
  float glossBroad = mix(36.0, 14.0, 1.0 - distNormFade);
  float specBroad = pow(max(dot(N, H), 0.0), glossBroad);
  float specSparkle = pow(max(dot(N, H), 0.0), mix(360.0, 48.0, 1.0 - distNormFade));
  col += uSunColor * (specBroad * max(dot(N, L), 0.0) * 0.14 + specSparkle * max(dot(N, L), 0.0) * 0.52) * (0.25 + 0.75 * distNormFade);

  float contactBand = uHasSceneDepth > 0.5 ? (1.0 - smoothstep(0.0, ${f(T.contactFoamDepthM)}, rayDepth)) : (1.0 - smoothstep(0.0, 0.22, depth));
  float shoreN1 = vNoise(worldXZ * 4.5 + vec2(t * 0.28, -t * 0.21));
  float shoreN2 = vNoise(worldXZ * 11.5 - vec2(t * 0.38, t * 0.31));
  float contactFoam = contactBand * smoothstep(0.42, 0.84, shoreN1 * 0.52 + shoreN2 * 0.48 + (1.0 - smoothstep(0.0, 0.12, rayDepth)) * 0.38);

  float surfSlope = length(surfN.xz) / max(abs(surfN.y), 0.001);
  float rapidGate = max(smoothstep(${f(T.rapidsSlopeMin)}, ${f(T.rapidsSlopeMax)}, surfSlope), smoothstep(${f(T.rapidsFlowMin)}, ${f(T.rapidsFlowMax)}, flowSpd));
  float rapidCell = mix(vNoise(worldXZ * ${f(T.rapidsMacroFreq)} - vFlow * (p0 * 2.4)), vNoise((worldXZ + vec2(3.7, 5.1)) * ${f(T.rapidsMacroFreq)} - vFlow * (p1 * 2.4)), pBlend);
  float rapidsFoam = rapidGate * (1.0 - fallMask) * smoothstep(${f(T.rapidsThresholdMin)}, ${f(T.rapidsThresholdMax)}, rapidCell * 0.65 + shoreN2 * 0.35);

  float gravStretch = sqrt(max(1.0 + 19.6 * max(fallUvY, 0.0), 1.0));
  vec2 cellUv = vec2(vUv.x * 8.0 * 4.5, fallUvY / (0.85 + 0.25 * gravStretch) - t * 2.35);
  float cellCoarse = vNoise(floor(cellUv * 2.0) * 0.5);
  float cellStreak = vNoise(vec2(floor(vUv.x * 36.0) * 0.5, cellUv.y * 4.5));
  float fallFoam = fallMask * smoothstep(0.28, 0.86, cellCoarse * 0.52 + cellStreak * 0.48) * 0.78;
  float crestFoam = crestMask * smoothstep(0.22, 0.78, cellStreak * 0.6 + shoreN1 * 0.4) * 0.82;
  float boilWave = sin(length(worldXZ - floor(worldXZ) - 0.5) * 8.0 + shoreN1 * 4.0 - t * 6.2) * 0.5 + 0.5;
  float impactFoam = impactMask * smoothstep(0.32, 0.88, boilWave * 0.65 + shoreN2 * 0.35) * 0.90;

  float foamScale = max(uFoamStrength, 0.0) / ${f(T.defaultFoamStrength)};
  float surfaceFoam = clamp(max(contactFoam, rapidsFoam) * foamScale, 0.0, 1.0) * (0.35 + 0.65 * distNormFade);
  float cascadeFoam = clamp(max(max(fallFoam, crestFoam), impactFoam) * max(foamScale, 0.75), 0.0, 1.0);
  float totalFoam = max(surfaceFoam, cascadeFoam);

  vec3 cascadeCore = mix(vec3(0.14, 0.56, 0.66), vec3(${FOAM_RGB}), cascadeFoam);
  col = mix(col, vec3(${FOAM_RGB}), surfaceFoam * 0.68);
  col = mix(col, cascadeCore + vec3(0.08, 0.14, 0.18) * sunH, max(crestMask, fallMask));
  col = mix(col, vec3(${FOAM_RGB}), impactFoam * 0.72);
  float alpha = mix(max(surfaceAlpha, surfaceFoam * 0.52), clamp(mix(${f(T.cascadeCoreAlphaMin)}, ${f(T.cascadeCoreAlphaMax)}, totalFoam), ${f(T.cascadeCoreAlphaMin)}, ${f(T.cascadeCoreAlphaMax)}), max(crestMask, fallMask));

  if (uIsUnderwater > 0.001) {
    float cosThetaI = max(0.0, dot(-V, N));
    float winMask = smoothstep(${f(T.snellCritCos - 0.05)}, ${f(T.snellCritCos + 0.05)}, cosThetaI);
    vec3 refrAirDir = dot(-V, -N) < -${f(T.snellCritCos)} ? normalize(refract(-V, -N, 1.333)) : normalize(vec3(-V.x, 0.05, -V.z));
    vec3 winSky = sampleSkyFallback(refrAirDir, L);
    vec3 tirCol = vec3(${UW_TINT_RGB}) * 0.62 + body * 0.45;
    float uwRays = caustics * (max(uGodRayStrength, 0.0) / ${f(T.defaultGodRayStrength)});
    vec3 uwSurfCol = mix(tirCol, winSky, winMask) + vec3(0.06, 0.19, 0.22) * uwRays * (0.35 + 0.65 * winMask);
    vec3 uwAtten = exp(-dist * vec3(${UW_EXT_RGB}) * mix(1.4, 0.6, clamp(uUnderwaterClarity, 0.05, 0.99)));
    col = mix(col, mix(vec3(${UW_TINT_RGB}), uwSurfCol, uwAtten), uIsUnderwater);
    alpha = mix(alpha, mix(0.94, 0.52, winMask), uIsUnderwater);
  } else {
    float fgClear = smoothstep(${f(A.aerialNearMeters)}, ${f(A.aerialMidMeters)}, dist);
    float farMix = smoothstep(${f(A.aerialMidMeters)}, ${f(A.aerialFarMeters)}, dist);
    float rayleighT = clamp(1.0 - exp(-max(dist - ${f(A.aerialNearMeters)}, 0.0) * max(uFogDensity, 0.0) * 1.15), 0.0, 0.88) * fgClear * ${f(A.aerialRayleighGain)};
    vec3 midSteel = mix(uSkyColor * 1.12, mix(vec3(0.46, 0.62, 0.82), uHorizonColor, 0.28), 0.54);
    vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), uHorizonColor, 0.65), uFogColor, 0.42);
    vec3 scatterCol = mix(midSteel, farHaze, farMix);
    float mieDot = max(dot(-V, L), 0.0);
    scatterCol += uSunColor * (pow(mieDot, 4.0) * 0.42 + pow(mieDot, 24.0) * 0.38) * ${f(A.aerialMieGain)} * farMix;
    float expFog = 1.0 - exp(-pow(dist * max(uFogDensity, 0.0), 2.0));
    col = mix(col, scatterCol, clamp(max(rayleighT, expFog), 0.0, 0.96));
  }

  gl_FragColor = vec4(softShoulderCap(col), alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`.trim();
