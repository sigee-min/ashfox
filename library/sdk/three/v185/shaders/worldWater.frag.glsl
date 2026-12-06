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
uniform float uCameraSubterraneanFactor;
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
varying float vMarine;
varying vec4 vReflCoord;
varying float vSkyAccess;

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

float fbm2(vec2 p) {
  float v = 0.55 * vNoise(p);
  v += 0.30 * vNoise(p * 2.13 + vec2(3.7, 1.9));
  v += 0.15 * vNoise(p * 4.31 - vec2(2.3, 5.1));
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
  float cap = ASHFOX_BLOOM_SAFE_MAX_LUM;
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
  float gain = (0.36 + 0.64 * distNormFade) * waveAmp;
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
  vec3 shallowCol = mix(vec3(0.10, 0.46, 0.44), vec3(0.06, 0.44, 0.50), marine);
  vec3 deepCol = mix(vec3(0.025, 0.14, 0.18), vec3(0.014, 0.092, 0.235), marine);
  vec3 absorbCoeff = mix(vec3(0.68, 0.24, 0.15), vec3(0.56, 0.17, 0.095), marine);
  vec3 bodyAbsorb = exp(-optDepth * absorbCoeff * (1.35 - clarity * 0.85));
  vec3 body = mix(deepCol, shallowCol, clamp(bodyAbsorb.g, 0.0, 1.0));
  if (uHasSceneDepth > 0.5) {
    vec3 sceneBg = texture2D(uSceneColorMap, safeRefrUv).rgb;
    body = mix(body, sceneBg * bodyAbsorb, clamp(exp(-optDepth * (0.48 - clarity * 0.34)), 0.06, 0.94));
  }

  float sunH = max(dot(L, vec3(0.0, 1.0, 0.0)), 0.05);
  float caustics = 0.0;
  if (depth <= 6.5 && distNormFade >= 0.05) {
    vec3 viewRay = dist > 0.001 ? (vWorldPos - cameraPosition) / dist : vec3(0.0, -1.0, 0.0);
    vec3 bedWorldPos = vWorldPos + viewRay * rayDepth;
    float c0 = causticPattern(bedWorldPos.xz * 0.72 + vec2(t * 0.09, 0.0), t);
    float c1 = causticPattern(bedWorldPos.xz * 1.15 - vec2(0.0, t * 0.11), t * 1.12);
    caustics = (c0 * 0.58 + c1 * 0.42) * exp(-optDepth * 0.42) * sunH * (1.0 - fallMask);
    float causticGain = max(uCausticsStrength, 0.0) / ASHFOX_DEFAULT_CAUSTICS_STRENGTH;
    body += vec3(0.16, 0.42, 0.46) * caustics * causticGain * 0.52;
  }

  float hgForward = pow(max(dot(-V, L), 0.0), 4.0) * 0.68 + pow(max(dot(-V, normalize(L + vec3(0.0, 0.35, 0.0))), 0.0), 2.5) * 0.32;
  float sssWeight = clamp(vWaveCrest * 0.75 + crestMask * 0.95 + fallMask * 0.45, 0.0, 1.2);
  body += vec3(0.08, 0.62, 0.66) * uSunColor * hgForward * sssWeight * (0.35 + 0.65 * clarity);

  float skyAccess = clamp(vSkyAccess, 0.03, 1.0);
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

  float fresnel = clamp(ASHFOX_FRESNEL_F0 + (1.0 - ASHFOX_FRESNEL_F0) * pow(1.0 - max(dot(N, V), 0.0), 5.0), 0.02, 0.94);
  float grazingBias = clamp(dot(N, V) * 1.15, 0.25, 1.0);
  float surfaceAlpha = clamp(1.0 - exp(-optDepth * (0.98 - clarity * 0.56)) * grazingBias + fresnel * 0.34, 0.38, 0.97);
  vec3 col = mix(body, refl, fresnel * 0.72 * reflAccess);

  vec3 H = normalize(L + V);
  float glossBroad = mix(36.0, 14.0, 1.0 - distNormFade);
  float specBroad = pow(max(dot(N, H), 0.0), glossBroad);
  float specSparkle = pow(max(dot(N, H), 0.0), mix(360.0, 48.0, 1.0 - distNormFade));
  col += uSunColor * (specBroad * max(dot(N, L), 0.0) * 0.14 + specSparkle * max(dot(N, L), 0.0) * 0.52) * (0.25 + 0.75 * distNormFade);

  float contactBand = uHasSceneDepth > 0.5 ? (1.0 - smoothstep(0.0, ASHFOX_CONTACT_FOAM_DEPTH_M, rayDepth)) : (1.0 - smoothstep(0.0, 0.22, depth));
  float shoreN1 = vNoise(worldXZ * 4.5 + vec2(t * 0.28, -t * 0.21));
  float shoreN2 = vNoise(worldXZ * 11.5 - vec2(t * 0.38, t * 0.31));
  float contactFoam = contactBand * smoothstep(0.42, 0.84, shoreN1 * 0.52 + shoreN2 * 0.48 + (1.0 - smoothstep(0.0, 0.12, rayDepth)) * 0.38);

  float surfSlope = length(surfN.xz) / max(abs(surfN.y), 0.001);
  float rapidGate = max(smoothstep(ASHFOX_RAPIDS_SLOPE_MIN, ASHFOX_RAPIDS_SLOPE_MAX, surfSlope), smoothstep(ASHFOX_RAPIDS_FLOW_MIN, ASHFOX_RAPIDS_FLOW_MAX, flowSpd));
  float rapidCell = mix(vNoise(worldXZ * ASHFOX_RAPIDS_MACRO_FREQ - vFlow * (p0 * 2.4)), vNoise((worldXZ + vec2(3.7, 5.1)) * ASHFOX_RAPIDS_MACRO_FREQ - vFlow * (p1 * 2.4)), pBlend);
  float rapidsFoam = rapidGate * (1.0 - fallMask) * smoothstep(ASHFOX_RAPIDS_THRESHOLD_MIN, ASHFOX_RAPIDS_THRESHOLD_MAX, rapidCell * 0.65 + shoreN2 * 0.35);

  vec2 flowUv = vec2(vUv.x * ASHFOX_WATER_UV_METRES * 1.35, fallUvY / (0.85 + 0.25 * gravStretch) - t * 2.15);
  float wispMacro = fbm2(flowUv * vec2(1.4, 0.42));
  float wispFine = fbm2(flowUv * vec2(3.8, 0.85) + vec2(wispMacro * 0.9, -t * 0.65));
  float streakField = wispMacro * 0.52 + wispFine * 0.48;
  float fallFoam = fallMask * smoothstep(0.56, 0.86, streakField);
  float crestFoam = crestMask * smoothstep(0.46, 0.82, wispFine * 0.62 + shoreN1 * 0.38);
  float boilField = fbm2(worldXZ * 2.8 - vFlow * (t * 0.6) + vec2(0.0, -t * 1.4));
  float impactFoam = impactMask * smoothstep(0.42, 0.82, boilField * 0.65 + shoreN2 * 0.35);

  float waveCapFoam = smoothstep(0.45, 0.92, vWaveCrest * marine) * smoothstep(0.45, 0.80, shoreN1) * 0.42;
  float foamScale = max(uFoamStrength, 0.0) / ASHFOX_DEFAULT_FOAM_STRENGTH;
  float surfaceFoam = clamp(max(max(contactFoam, rapidsFoam), waveCapFoam) * foamScale, 0.0, 1.0) * (0.35 + 0.65 * distNormFade);
  float fallWisp = clamp(fallFoam * foamScale, 0.0, 1.0) * 0.14;
  float crestRim = clamp(crestFoam * foamScale, 0.0, 1.0) * 0.20;
  float impactBoil = clamp(impactFoam * foamScale, 0.0, 1.0) * 0.30;
  float cascadeFoamWeight = max(fallWisp, max(crestRim, impactBoil));
  float foamMix = clamp(max(surfaceFoam * 0.68, cascadeFoamWeight), 0.0, 0.68);
  col = mix(col, vec3(ASHFOX_FOAM_RGB), foamMix);
  float cascadeSheetAlpha = clamp(mix(ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX, cascadeFoamWeight / 0.30), ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX);
  float alpha = mix(max(surfaceAlpha, surfaceFoam * 0.52), cascadeSheetAlpha, fallMask);

  if (uIsUnderwater > 0.001) {
    float cosThetaI = max(0.0, dot(-V, N));
    float winMask = smoothstep(ASHFOX_SNELL_CRIT_MIN, ASHFOX_SNELL_CRIT_MAX, cosThetaI);
    vec3 refrAirDir = dot(-V, -N) < -ASHFOX_SNELL_CRIT_COS ? normalize(refract(-V, -N, 1.333)) : normalize(vec3(-V.x, 0.05, -V.z));
    vec3 winSky = sampleSkyFallback(refrAirDir, L);
    vec3 tirCol = vec3(ASHFOX_UW_TINT_RGB) * 0.62 + body * 0.45;
    float uwRays = caustics * (max(uGodRayStrength, 0.0) / ASHFOX_DEFAULT_GOD_RAY_STRENGTH);
    vec3 uwSurfCol = mix(tirCol, winSky, winMask) + vec3(0.06, 0.19, 0.22) * uwRays * (0.35 + 0.65 * winMask);
    vec3 uwAtten = exp(-dist * vec3(ASHFOX_UW_EXT_RGB) * mix(1.4, 0.6, clamp(uUnderwaterClarity, 0.05, 0.99)));
    col = mix(col, mix(vec3(ASHFOX_UW_TINT_RGB), uwSurfCol, uwAtten), uIsUnderwater);
    alpha = mix(alpha, mix(0.94, 0.52, winMask), uIsUnderwater);
  } else {
    float fgClear = smoothstep(ASHFOX_AERIAL_NEAR_M, ASHFOX_AERIAL_MID_M, dist);
    float farMix = smoothstep(ASHFOX_AERIAL_MID_M, ASHFOX_AERIAL_FAR_M, dist);
    float rayleighT = clamp(1.0 - exp(-max(dist - ASHFOX_AERIAL_NEAR_M, 0.0) * max(uFogDensity, 0.0) * 1.15), 0.0, 0.88) * fgClear * ASHFOX_AERIAL_RAYLEIGH_GAIN;
    vec3 midSteel = mix(uSkyColor * 1.12, mix(vec3(0.46, 0.62, 0.82), uHorizonColor, 0.28), 0.54);
    vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), uHorizonColor, 0.65), uFogColor, 0.42);
    vec3 scatterCol = mix(midSteel, farHaze, farMix);
    float mieDot = max(dot(-V, L), 0.0);
    scatterCol += uSunColor * (pow(mieDot, 4.0) * 0.42 + pow(mieDot, 24.0) * 0.38) * ASHFOX_AERIAL_MIE_GAIN * farMix;
    vec3 subShadow = vec3(0.0024, 0.0034, 0.0056);
    float subMix = clamp(max(1.0 - skyAccess, uCameraSubterraneanFactor * 0.85), 0.0, 1.0);
    scatterCol = mix(scatterCol, subShadow, subMix);
    float expFog = 1.0 - exp(-pow(dist * max(uFogDensity, 0.0), 2.0));
    col = mix(col, scatterCol, clamp(max(rayleighT, expFog), 0.0, 0.96));
  }

  gl_FragColor = vec4(softShoulderCap(col), alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
