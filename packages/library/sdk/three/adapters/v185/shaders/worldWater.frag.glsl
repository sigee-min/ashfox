uniform float uTime;
// The values of each water body, read for the body the vertex names.
uniform vec4 uBodyMotion[ASHFOX_WATER_BODIES];
uniform vec4 uBodyFoam[ASHFOX_WATER_BODIES];
uniform vec4 uBodyLight[ASHFOX_WATER_BODIES];
uniform vec4 uBodyFoamColor[ASHFOX_WATER_BODIES];
uniform vec4 uBodyAbsorb[ASHFOX_WATER_BODIES];
uniform vec4 uBodyShoreAbsorb[ASHFOX_WATER_BODIES];
uniform vec4 uBodyEmission[ASHFOX_WATER_BODIES];
uniform vec4 uBodyShallow[ASHFOX_WATER_BODIES];
flat varying int vWaterBody;
#define uMotionSpeed uBodyMotion[vWaterBody].x
#define uFlowSpeed uBodyMotion[vWaterBody].y
#define uRippleSlope uBodyMotion[vWaterBody].z
#define uRefraction uBodyMotion[vWaterBody].w
#define uFoamStrength uBodyFoam[vWaterBody].x
#define uFoamStyle uBodyFoam[vWaterBody].y
#define uFoamBandWidthM uBodyFoam[vWaterBody].z
#define uFoamPersistenceS uBodyFoam[vWaterBody].w
#define uClarity uBodyLight[vWaterBody].x
#define uCausticsStrength uBodyLight[vWaterBody].y
#define uGodRayStrength uBodyLight[vWaterBody].z
#define uFoamColor uBodyFoamColor[vWaterBody].rgb
#define uWaterRoughness uBodyFoamColor[vWaterBody].w
#define uWaterAbsorbCoeff uBodyAbsorb[vWaterBody].rgb
#define uToksvigDistM uBodyAbsorb[vWaterBody].w
#define uWaterShoreAbsorbCoeff uBodyShoreAbsorb[vWaterBody].rgb
#define uToksvigRoughnessGain uBodyShoreAbsorb[vWaterBody].w
#define uWaterShallowCol uBodyShallow[vWaterBody].rgb
// Drift of the surface along the current, metres per second.
uniform float uWaterCausticOctaves;
uniform float uHasEnvMap;
uniform sampler2D uEnvMap;
uniform float uEnvMapValidity;
uniform float uHasSceneDepth;
#ifndef TONE_MAPPING
uniform float toneMappingExposure;
#define ASHFOX_WATER_EXPOSURE toneMappingExposure
#else
#define ASHFOX_WATER_EXPOSURE 1.0
#endif
uniform sampler2D uSceneColorMap;
uniform sampler2D uSceneDepthMap;
uniform float uHasExternalSsr;
uniform float uSsrWeight;
uniform mat4 uSceneProjection;
uniform mat4 uSceneProjectionInverse;
uniform vec2 uResolution;
uniform float uHasDepth;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uHorizonColor;
uniform vec3 uWaterSssTint;
uniform vec3 uSkyIrradiance;
uniform float uDaylight;
uniform float uCloudCoverage;
uniform float uCloudDensity;
uniform float uCloudContrast;
uniform float uCloudAltitude;
uniform vec2 uCloudWindDir;
uniform float uCloudWindSpeed;
uniform float uCloudTime;
uniform float uCloudStorm;
uniform sampler2D uCloudFieldTex;
uniform vec4 uCloudFieldWindow;
uniform float uCloudFieldReady;
uniform float uRainIntensity;
uniform float uWetness;
uniform float uAshfoxRippleTime;
uniform float uAshfoxRippleRate;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
varying vec3 vCascade;
varying float vViewZ;
varying float vWaveCrest;
varying float vSkyAccess;
varying float vSkyExposure;

// @ashfox:generated-start noise
// @ashfox:generated-end noise
// @ashfox:generated-start waterOptics
// @ashfox:generated-end waterOptics
// @ashfox:generated-start waterSurface
// @ashfox:generated-end waterSurface
// @ashfox:generated-start wetness
// @ashfox:generated-end wetness

vec4 waterViewPosition(vec2 uv, float depth, mat4 projectionInverse) {
  #ifndef USE_REVERSED_DEPTH_BUFFER
    depth = depth * 2.0 - 1.0;
  #endif
  return projectionInverse * vec4(uv * 2.0 - 1.0, depth, 1.0);
}

float linearizeSceneDepth(float depth) {
  #ifndef USE_REVERSED_DEPTH_BUFFER
    depth = depth * 2.0 - 1.0;
  #endif
  float z = uSceneProjectionInverse[2].z * depth + uSceneProjectionInverse[3].z;
  float w = uSceneProjectionInverse[2].w * depth + uSceneProjectionInverse[3].w;
  return -z / w;
}

vec3 waterScenePosition(vec2 uv, float depth, mat4 projectionInverse) {
  vec4 view = waterViewPosition(uv, depth, projectionInverse);
  vec3 pos = view.xyz / view.w;
  // Undo the view rotation with its transpose, then restore the camera origin.
  return cameraPosition + vec3(dot(viewMatrix[0].xyz, pos), dot(viewMatrix[1].xyz, pos), dot(viewMatrix[2].xyz, pos));
}

vec2 smoothRippleGrad(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 du = 30.0 * f * f * (f * (f - 2.0) + 1.0);
  float a = ashfoxHash21(i);
  float b = ashfoxHash21(i + vec2(1.0, 0.0));
  float c = ashfoxHash21(i + vec2(0.0, 1.0));
  float d = ashfoxHash21(i + vec2(1.0, 1.0));
  return du * vec2(mix(b - a, d - c, u.y), mix(c - a, d - b, u.x));
}

// Isotropic decorrelated multi-scale world-space ripple normal (derivative-filtered, zero stripes).
// Replaces baked striped normal maps and flow-aligned periodic double-phase blending.
vec3 evalWorldRippleNormal(vec2 worldP, vec2 drift, float t, float slopeAmp, float footprint, out float outVar) {
  outVar = 0.0;
  if (slopeAmp <= 0.0001) return vec3(0.0, 1.0, 0.0);
  vec2 adv = drift * t;
  vec2 grad = vec2(0.0);
  // Four incommensurate scales rotated at irrational angles (18, 81, 153, 223 deg) with independent drift.
  const float freqs[4] = float[4](0.42, 0.89, 1.79, 3.67);
  const float weights[4] = float[4](0.22, 0.30, 0.28, 0.20);
  const vec2 cs[4] = vec2[4](
    vec2(0.9523, 0.3051),
    vec2(0.1502, 0.9886),
    vec2(-0.8906, 0.4547),
    vec2(-0.7330, -0.6803)
  );
  const vec2 drifts[4] = vec2[4](
    vec2(0.38, 0.14),
    vec2(-0.29, 0.44),
    vec2(0.52, -0.37),
    vec2(-0.61, -0.49)
  );
  const vec2 offsets[4] = vec2[4](
    vec2(0.0, 0.0),
    vec2(13.7, 7.3),
    vec2(-21.4, 19.1),
    vec2(31.2, -14.8)
  );
  for (int i = 0; i < 4; i++) {
    float f = freqs[i];
    float w = weights[i];
    float fade = 1.0 - smoothstep(0.18, 0.72, footprint * f);
    vec2 d = cs[i];
    mat2 rot = mat2(d.x, d.y, -d.y, d.x);
    vec2 q = rot * (worldP - adv) * f + drifts[i] * (t * (0.28 + 0.14 * f)) + offsets[i];
    if (fade > 0.001) {
      vec2 g = smoothRippleGrad(q) * rot;
      grad += g * (w * fade);
    }
    float unresolved = 1.0 - fade;
    outVar += unresolved * (w * slopeAmp) * (w * slopeAmp) * 0.12;
  }
  vec2 s = -grad * slopeAmp;
  return normalize(vec3(s.x, 1.0, s.y));
}

// Shared overcast hemisphere blend factor from cloudDensity.glsl (indirect sky miss / env validity).
float evalCloudAttenuation(float coverage, float density, float contrast) {
  return ashfoxCloudOvercastFactor(coverage, density, contrast);
}

// Unified live weather state shared across reflection misses, baked env invalidation,
// solar glint suppression, and bed caustics (works identically for clear, overcast, rain, ashfall).
vec3 evalWaterWeatherState() {
  float fogDensity = max(uAerialFogDensity, 0.0);
  float fogTotal = fogDensity + max(uAerialMistDensity, 0.0);
  // Clear/dawn/dusk/night air uses 0.0012..0.0034 and valley mist stays localized near terrain.
  // Only genuinely dense volumetric fog suppresses clear-sky reflections, glint, and caustics.
  float fogGate = smoothstep(0.005, 0.025, fogDensity);
  float baseLum = dot(uAerialHorizonBase, vec3(0.2126, 0.7152, 0.0722));
  float baseSat = length(uAerialHorizonBase - vec3(baseLum)) / max(baseLum, 0.0001);
  // Ashfall and storm decks raise achromatic aerial base scatter while rainIntensity may remain 0.
  float aerialMist = smoothstep(0.05, 0.18, baseLum) * (1.0 - smoothstep(0.20, 0.52, baseSat));
  float aerialOn = step(0.0001, fogTotal + dot(uAerialHorizonBase, vec3(1.0)));
  float haze = clamp(
    max(clamp(uRainIntensity, 0.0, 1.0) * 0.92, max(fogGate * 0.90, aerialMist * aerialOn)),
    0.0,
    1.0
  );
  float cloudAtten = evalCloudAttenuation(uCloudCoverage, uCloudDensity, uCloudContrast);
  float overcast = clamp(max(cloudAtten, haze), 0.0, 1.0);
  return vec3(overcast, haze, cloudAtten);
}

vec3 evalWeatherSkyMiss(vec3 reflDir) {
  vec3 d = normalize(vec3(reflDir.x, max(reflDir.y, 0.0), reflDir.z));
  float h = clamp(d.y, 0.0, 1.0);
  vec3 wState = evalWaterWeatherState();
  float overcast = wState.x;
  float haze = wState.y;
  vec3 clearSky = mix(uHorizonColor, uSkyColor, pow(h, 0.55));
  float clearSkyLum = max(dot(clearSky, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  vec3 overcastClearFallback = mix(clearSky, vec3(clearSkyLum * mix(1.0, 0.72, wState.z)), overcast * 0.82);
  float hasAerial = step(0.0001, max(uAerialFogDensity, 0.0) + max(uAerialMistDensity, 0.0) + dot(uAerialHorizonBase, vec3(1.0)));
  if (hasAerial < 0.5) return overcastClearFallback;

  float sunLen = length(uAerialSunDir);
  vec3 sDir = sunLen > 0.0001 ? uAerialSunDir / sunLen : normalize(uSunDir);
  float cosT = clamp(dot(d, sDir), -1.0, 1.0);
  float phaseR = 0.0596831 * (1.0 + cosT * cosT);
  float dm = max(h - 0.001, 0.0);
  vec3 rVec = mix(uAerialHorizonRayleigh, uAerialUpperRayleigh, clamp(dm / 0.28, 0.0, 1.0));
  vec3 mVec = uAerialHorizonMie / (1.0 + dm * 20.0);
  float mieFade = 0.14 / pow(max(1.32 - 0.96 * cosT, 0.08), 1.25);
  vec3 aerialSky = max(uAerialHorizonBase + rVec * phaseR + mVec * mieFade * 0.18, vec3(0.0));
  float baseLum = max(dot(uAerialHorizonBase, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  float aerLum = dot(aerialSky, vec3(0.2126, 0.7152, 0.0722));
  vec3 weatherTint = uAerialHorizonBase / baseLum;
  // Use warm aerial base tint only for real haze/ashfall; pure clouds desaturate and darken neutrally.
  vec3 overcastTint = mix(vec3(1.0), weatherTint, haze * 0.85);
  float cloudDarken = mix(1.0, 0.72, wState.z);
  vec3 overcastSky = mix(aerialSky, vec3(aerLum * cloudDarken) * overcastTint, 0.90);
  vec3 weatherSky = mix(aerialSky, overcastSky, overcast);
  // Modulate subtle zenith darkening inside heavy ashfall/storm without leaking blue clearSky.
  float zenithShade = mix(1.0, 0.76, h * haze);
  weatherSky *= zenithShade;
  float horizonBlend = exp(-h * 6.0);
  // Under overcast/ashfall/fog, live aerial state owns the full hemisphere (zero blue leak).
  float wMix = clamp(max(horizonBlend, max(overcast, haze)), 0.0, 1.0);
  return mix(clearSky, weatherSky, wMix);
}

vec3 sampleEnvReflection(vec3 reflDir) {
  vec3 analyticMiss = evalWeatherSkyMiss(reflDir);
  if (uHasEnvMap > 0.5 && uEnvMapValidity > 0.001) {
    vec3 d = normalize(reflDir);
    vec2 equirectUv = vec2(atan(d.z, d.x) * 0.15915494 + 0.5, asin(clamp(d.y, -1.0, 1.0)) * 0.31830989 + 0.5);
    vec3 envTex = textureLod(uEnvMap, equirectUv, 0.0).rgb;
    vec3 wState = evalWaterWeatherState();
    // Stale clear-sky envMaps lack live weather haze/ashfall; blend strictly toward analyticMiss.
    float envSuppress = clamp(max(wState.x * 0.82, wState.y * 0.95), 0.0, 1.0);
    float envWeight = clamp(uEnvMapValidity, 0.0, 1.0) * (1.0 - envSuppress);
    return mix(analyticMiss, envTex, envWeight);
  }
  return analyticMiss;
}

// @ashfox:hook waterReflectionMiss
// Named shader composition point for R3 voxel ray reflection misses.
// Passes world position, reflected direction, and the current weather-aware environment result.
// Returns envResult unchanged when no ray provider is bound.
#ifndef ASHFOX_WATER_REFLECTION_MISS_HOOK
vec3 ashfoxWaterReflectionMiss(vec3 worldPos, vec3 reflDir, vec3 envResult) {
  return envResult;
}
#endif

bool ashfoxWaterUvInside(vec2 uv, float margin) {
  return uv.x > margin && uv.x < 1.0 - margin && uv.y > margin && uv.y < 1.0 - margin;
}

bool waterRawDepthValid(float rawDepth) {
  #ifdef USE_REVERSED_DEPTH_BUFFER
    return rawDepth > 0.000001 && rawDepth <= 1.0;
  #else
    return rawDepth >= 0.0 && rawDepth < 0.999999;
  #endif
}

vec4 ashfoxWaterClip(vec3 point) {
  return uSceneProjection * (viewMatrix * vec4(point, 1.0));
}

float ashfoxWaterSide(vec4 clip) {
  if (clip.w <= 0.0 || any(greaterThanEqual(abs(clip.xy), vec2(clip.w)))) return 2.0;
  float raw = texture2D(uSceneDepthMap, clip.xy / clip.w * 0.5 + 0.5).r;
  if (!waterRawDepthValid(raw)) return -2.0;
  #ifdef USE_REVERSED_DEPTH_BUFFER
    return clip.z > raw * clip.w ? -1.0 : 1.0;
  #else
    return clip.z < (raw * 2.0 - 1.0) * clip.w ? -1.0 : 1.0;
  #endif
}

vec4 ashfoxWaterSeen(vec4 clip) {
  vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
  float raw = texture2D(uSceneDepthMap, uv).r;
  #ifdef USE_REVERSED_DEPTH_BUFFER
    float own = clip.z / clip.w;
  #else
    float own = clip.z / clip.w * 0.5 + 0.5;
  #endif
  return vec4(waterScenePosition(uv, raw, uSceneProjectionInverse), linearizeSceneDepth(own) - linearizeSceneDepth(raw));
}

// @ashfox:generated-start waterRefraction
// @ashfox:generated-end waterRefraction

// Clamp reflection taps to valid texel centers; fold only the underwater bed fallback.
vec2 waterReflectionUv(vec4 clip, bool bed) {
  vec2 halfTexel = 0.5 / uResolution;
  vec2 uv = clip.xy / clip.w * 0.5 + 0.5;
  if (bed) {
    // The off-screen footprint grows with distance. Fold it toward nearby
    // visible bottom without reaching back across the horizon.
    vec2 edge = clamp(uv, 0.0, 1.0);
    vec2 outside = uv - edge;
    uv = edge - outside / (1.0 + 4.0 * abs(outside));
  }
  return clamp(uv, halfTexel, 1.0 - halfTexel);
}

// The reflected cone grows with the distance from the interface to the hit.
// Reject sky and foreground taps before they can enter the internal reflection.
vec3 waterBedReflection(vec2 uv, float travel, float cone) {
  float radius = clamp(cone * travel * abs(uSceneProjection[1][1]) * uResolution.y /
                       max(2.0 * linearizeSceneDepth(texture2D(uSceneDepthMap, uv).r), 0.001), 0.5, 12.0);
  ivec2 size = textureSize(uSceneColorMap, 0);
  vec3 sum = texelFetch(uSceneColorMap, min(ivec2(uv * vec2(size)), size - 1), 0).rgb;
  float weight = 1.0;
  for (int i = 0; i < 8; ++i) {
    float angle = float(i) * 2.399963;
    vec2 tap = uv + vec2(cos(angle), sin(angle)) * sqrt((float(i) + 0.5) / 8.0) * radius / uResolution;
    float raw = texture2D(uSceneDepthMap, tap).r;
    if (ashfoxWaterUvInside(tap, 0.0) && waterRawDepthValid(raw) &&
        waterScenePosition(tap, raw, uSceneProjectionInverse).y < vWorldPos.y) {
      sum += texelFetch(uSceneColorMap, min(ivec2(tap * vec2(size)), size - 1), 0).rgb;
      weight += 1.0;
    }
  }
  return sum / weight;
}

float waterClipExit(vec4 c0, vec4 c1) {
  vec4 d0 = vec4(c0.w - c0.x, c0.w + c0.x, c0.w - c0.y, c0.w + c0.y);
  vec4 d1 = vec4(c1.w - c1.x, c1.w + c1.x, c1.w - c1.y, c1.w + c1.y);
  vec4 u = mix(vec4(1.0), d0 / max(d0 - d1, vec4(1e-6)), lessThanEqual(d1, vec4(0.0)));
  return min(min(u.x, u.y), min(u.z, u.w));
}

vec4 traceWaterReflection(vec3 worldPos, vec3 reflDir, vec2 screenUv, float cone, out float hitT) {
  hitT = 0.0;
  vec3 viewPos = (viewMatrix * vec4(worldPos, 1.0)).xyz;
  float waterViewZ = -viewPos.z;
  vec3 reflV = normalize(mat3(viewMatrix) * reflDir);
  float angleConf = 1.0 - smoothstep(0.76, 0.96, reflV.z);
  if (angleConf <= 0.001) return vec4(0.0);
  float invSteps = 1.0 / 32.0;
  float prevT = 0.0;
  vec2 bestUv = vec2(-1.0);
  float bestRawD = 1.0;
  float hitThicknessConf = 0.0;
  bool didHit = false;
  bool prevInFront = true;
  bool sawOcclusion = false;
  for (int i = 1; i <= 32; i++) {
    float frac = float(i) * invSteps;
    float t = 0.12 + 160.0 * frac * frac * (0.35 + 0.65 * frac);
    float thickness = max(0.55, (t - prevT) * 2.0);
    vec3 samplePos = viewPos + reflV * t;
    vec4 clip = uSceneProjection * vec4(samplePos, 1.0);
    bool exited = false;
    if (clip.w <= 0.001 || any(greaterThanEqual(abs(clip.xy), vec2(clip.w)))) {
      vec4 prevClip = uSceneProjection * vec4(viewPos + reflV * prevT, 1.0);
      float u = waterClipExit(prevClip, clip);
      if (u <= 0.0 || u >= 1.0) break;
      t = mix(prevT, t, u * 0.999);
      samplePos = viewPos + reflV * t;
      clip = uSceneProjection * vec4(samplePos, 1.0);
      if (clip.w <= 0.001 || any(greaterThanEqual(abs(clip.xy), vec2(clip.w)))) break;
      exited = true;
    }
    float rayZ = -samplePos.z;
    if (rayZ <= 0.1) break;
    vec2 uv = waterReflectionUv(clip, false);
    float rawD = texture2D(uSceneDepthMap, uv).r;
    if (t >= 0.22 && waterRawDepthValid(rawD) && length(uv - screenUv) > 0.002) {
      float sceneZ = linearizeSceneDepth(rawD);
      float diff = rayZ - sceneZ;
      bool inFront = diff < 0.0;
      if (sceneZ > 0.12 && diff >= 0.0) {
        if (prevInFront && diff <= thickness) {
          float lo = prevT;
          float hi = t;
          bestUv = uv;
          bestRawD = rawD;
          for (int b = 0; b < 6; b++) {
            float mid = 0.5 * (lo + hi);
            vec3 mp = viewPos + reflV * mid;
            vec4 mc = uSceneProjection * vec4(mp, 1.0);
            if (mc.w <= 0.001 || any(greaterThanEqual(abs(mc.xy), vec2(mc.w)))) { hi = mid; continue; }
            vec2 muv = waterReflectionUv(mc, false);
            float md = texture2D(uSceneDepthMap, muv).r;
            if (waterRawDepthValid(md) && -mp.z >= linearizeSceneDepth(md)) {
              hi = mid;
              bestUv = muv;
              bestRawD = md;
            } else {
              lo = mid;
            }
          }
          // Validate refined hit depth and surface height continuously; keep the hit on the reflecting side of the interface.
          float refinedRayZ = -(viewPos.z + reflV.z * hi);
          float refinedSceneZ = linearizeSceneDepth(bestRawD);
          float refinedDiff = refinedRayZ - refinedSceneZ;
          float thickConf = 1.0 - smoothstep(thickness * 0.35, thickness, abs(refinedDiff));
          vec3 hitWorld = waterScenePosition(bestUv, bestRawD, uSceneProjectionInverse);
          float heightFade = smoothstep(0.0, 0.14, (hitWorld.y - worldPos.y) * (uAshfoxUnderwater > 0.5 ? -1.0 : 1.0));
          float candConf = heightFade * thickConf;
          if (candConf > 0.001 && refinedSceneZ > 0.12) {
            didHit = true;
            hitT = hi;
            vec2 edge = smoothstep(vec2(0.0), vec2(0.08), min(bestUv, 1.0 - bestUv));
            hitThicknessConf = candConf * edge.x * edge.y;
            break;
          }
        }
        sawOcclusion = true;
      }
      prevInFront = inFront;
    }
    if (exited) break;
    prevT = t;
  }
  if (didHit) {
    float distFade = 1.0 - smoothstep(105.0, 160.0, hitT);
    float conf = clamp(distFade * angleConf * hitThicknessConf, 0.0, 1.0);
    vec3 hit = uAshfoxUnderwater > 0.5 ? waterBedReflection(bestUv, hitT, cone)
                                            : texture2D(uSceneColorMap, bestUv).rgb;
    return vec4(hit, conf);
  }
  // Unoccluded sky continuity: project true infinity direction and feather depth silhouettes.
  if (!sawOcclusion && uAshfoxUnderwater < 0.5) {
    vec4 skyClip = uSceneProjection * vec4(reflV, 0.0);
    if (skyClip.w > 0.001) {
      vec2 skyUv = (skyClip.xy / skyClip.w) * 0.5 + 0.5;
      if (ashfoxWaterUvInside(skyUv, 0.002)) {
        float rawSkyD = texture2D(uSceneDepthMap, skyUv).r;
        if (!waterRawDepthValid(rawSkyD)) {
          vec2 texel = 3.0 / max(uResolution, vec2(1.0));
          float clear = 0.0;
          clear += waterRawDepthValid(texture2D(uSceneDepthMap, clamp(skyUv + vec2(texel.x, 0.0), vec2(0.001), vec2(0.999))).r) ? 0.0 : 0.25;
          clear += waterRawDepthValid(texture2D(uSceneDepthMap, clamp(skyUv - vec2(texel.x, 0.0), vec2(0.001), vec2(0.999))).r) ? 0.0 : 0.25;
          clear += waterRawDepthValid(texture2D(uSceneDepthMap, clamp(skyUv + vec2(0.0, texel.y), vec2(0.001), vec2(0.999))).r) ? 0.0 : 0.25;
          clear += waterRawDepthValid(texture2D(uSceneDepthMap, clamp(skyUv - vec2(0.0, texel.y), vec2(0.001), vec2(0.999))).r) ? 0.0 : 0.25;
          vec2 edgeD = min(skyUv, 1.0 - skyUv);
          float skyFade = smoothstep(0.002, 0.12, min(edgeD.x, edgeD.y)) * angleConf * clear * 0.85;
          return vec4(texture2D(uSceneColorMap, skyUv).rgb, skyFade);
        }
      }
    }
  }
  return vec4(0.0);
}

// A lane has a stable width and phase. Fade each octave before its
// projected width falls below two pixels, including on grazing faces.
float waterLane(vec2 p, float scale, float footprint) {
  float lane = floor(p.x * scale);
  float seed = ashfoxHash21(vec2(lane, scale));
  float phase = p.y * (0.65 + seed * 0.4) + seed * 17.0;
  float envelope = smoothstep(0.0, 0.16, fract(phase)) * (1.0 - smoothstep(0.45, 1.0, fract(phase)));
  float intensity = ashfoxHash21(vec2(lane, floor(phase)));
  return mix(0.09, envelope * smoothstep(0.52, 0.98, intensity), 1.0 - smoothstep(0.25, 0.7, footprint * scale));
}

float waterChurn(vec2 p, float mask, float time, float footprint) {
  vec2 grid = floor(p * 16.0) / 16.0;
  float froth = ashfoxValueNoise(grid * 3.5 + vec2(time * 0.7, -time));
  float bubbles = ashfoxHash21(grid);
  float patches = smoothstep(0.69, 1.05, mask + 0.65 * (froth - 0.5) + bubbles * 0.26);
  return mix(patches, smoothstep(0.32, 1.0, mask), smoothstep(0.035, 0.15, footprint));
}

void main() {
  vec2 screenUv = clamp(gl_FragCoord.xy / max(uResolution, vec2(1.0)), vec2(0.001), vec2(0.999));
  vec3 toCam = cameraPosition - vWorldPos;
  float dist = length(toCam);
  vec3 V = dist > 0.001 ? toCam / dist : vec3(0.0, 1.0, 0.0);
  vec3 L = normalize(uSunDir);
  vec3 surfN = normalize(vWorldNormal);
  float isVert = 1.0 - abs(surfN.y);

  float crestMask = clamp(vCascade.x, 0.0, 1.0);
  float fallMask = clamp(max(vCascade.y, smoothstep(ASHFOX_FALL_VERT_MIN, ASHFOX_FALL_VERT_MAX, isVert)), 0.0, 1.0);
  float impactMask = clamp(vCascade.z, 0.0, 1.0);

  float boundaryM = uHasDepth > 0.5 ? max(vDepth, 0.0) : 0.0;
  float t = uTime * max(uMotionSpeed, 0.0);
  float distNormFade = 1.0 - smoothstep(uToksvigDistM, uToksvigDistM * 5.0, dist);
  vec2 worldXZ = vWorldPos.xz;
  float drop = boundaryM * impactMask;
  float foot = boundaryM * crestMask;
  float travel = sqrt(1.0 + 2.0 * drop) - 1.0;
  vec2 fallFlowUv = vec2(vUv.x, travel);
  float fallBlend = smoothstep(0.25, 0.65, isVert);
  vec2 samplePosM = mix(worldXZ, fallFlowUv, fallBlend);
  float footprint = max(length(dFdx(samplePosM)), length(dFdy(samplePosM)));
  float fineFade = 1.0 - smoothstep(0.05, 0.34, footprint);
  float slopeAmp = max(uRippleSlope, 0.0) * (1.0 - fallMask * 0.35);
  vec2 drift = vFlow * max(uFlowSpeed, 0.0);
  float waveVar = 0.0;
  vec3 tangN = evalWorldRippleNormal(samplePosM - drift * t, vec2(0.0), t, slopeAmp, footprint, waveVar);

  vec3 N = surfN;
  if (fallBlend < 0.5) {
    vec3 upRef = abs(surfN.z) < 0.95 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 Tvec = normalize(cross(upRef, surfN));
    vec3 Bvec = cross(surfN, Tvec);
    N = normalize(Tvec * tangN.x + surfN * tangN.y + Bvec * tangN.z);
  } else {
    vec3 rightVec = normalize(cross(vec3(0.0, 1.0, 0.0), surfN));
    vec3 downVec = cross(surfN, rightVec);
    N = normalize(surfN * tangN.y + rightVec * tangN.x * 0.55 + downVec * tangN.z * 0.55);
  }

  float rainMask = distNormFade * fineFade * ashfoxWetSkyMask(vSkyExposure, uRainIntensity, ASHFOX_WET_DRY_CUTOFF) * (1.0 - fallMask) * (1.0 - isVert);
  if (rainMask > 0.001 && uAshfoxRippleRate > 0.0) {
    float ripT = uAshfoxRippleTime;
    vec3 rainRipN = ashfoxWetRippleNormal(worldXZ, ripT, uRainIntensity, vec2(ASHFOX_WET_RIPPLE_FREQ, uAshfoxRippleRate));
    N = normalize(mix(N, rainRipN, rainMask));
  }

  vec2 safeRefrUv = screenUv;
  vec3 bedWorldPos = vWorldPos;
  bool bedVisible = false;
  float foamDepth = -1.0;
  // Packed wall depth is the height of the fall, not its optical thickness.
  float vertDepthM = mix(boundaryM, min(1.6, boundaryM), fallMask);
  vec3 refrN = normalize(mix(surfN, N, uRefraction));
  bool below = uAshfoxUnderwater > 0.5;
  vec3 ray = refract(-V, below ? -refrN : faceforward(refrN, -V, refrN),
                     below ? ASHFOX_WATER_IOR : 1.0 / ASHFOX_WATER_IOR);
  float incident = dot(-V, refrN);
  float critical = sqrt(1.0 - 1.0 / (ASHFOX_WATER_IOR * ASHFOX_WATER_IOR));
  float slope = length(tangN.xz);
  float cone = 2.0 * sqrt(pow(uWaterRoughness, 4.0) + waveVar + slope * slope);
  float width = clamp(fwidth(incident) + footprint / max(dist, 0.001) + cone, 0.005, 0.08);
  float side = below ? -1.0 : 1.0;
  float down = max(abs(ray.y), 0.001);
  if (uHasSceneDepth > 0.5) {
    float depth = texture2D(uSceneDepthMap, screenUv).r;
    // The eye ray often ends on the bank. Aim below the surface instead.
    // Two dry corners halve the packed depth at the rim. Use it only for aim.
    vec3 aim = vWorldPos - vec3(0.0, min(0.8, 2.0 * boundaryM), 0.0);
    vec4 clipBed = uSceneProjection * (viewMatrix * vec4(aim, 1.0));
    vec2 bedUv = clipBed.xy / clipBed.w * 0.5 + 0.5;
    float bedRaw = texture2D(uSceneDepthMap, bedUv).r;
    vec3 bedPoint = waterScenePosition(bedUv, bedRaw, uSceneProjectionInverse);
    vec3 bedFace = cross(dFdx(bedPoint), dFdy(bedPoint));
    if (waterRawDepthValid(depth) && linearizeSceneDepth(depth) > vViewZ) {
      if (!below && clipBed.w > 0.0 && ashfoxWaterUvInside(bedUv, 0.0) && waterRawDepthValid(bedRaw)
          && abs(bedFace.y) > 0.9 * length(bedFace)) foamDepth = vWorldPos.y - bedPoint.y;
      // A falling sheet is thin and does not shift what stands behind it.
      if (fallMask > 0.5) {
        bedWorldPos = waterScenePosition(screenUv, depth, uSceneProjectionInverse);
        bedVisible = true;
      }
    }
    if (fallMask < 0.5 && ray.y * side < 0.0 && uBodyEmission[vWaterBody].w < 1.0) {
      float pixel = 2.0 * vViewZ / (uSceneProjection[1][1] * uResolution.y);
      vec4 hit = ashfoxWaterTransmission(vWorldPos, -V, ray, boundaryM, pixel);
      if (hit.w > 0.0) {
        bedWorldPos = hit.xyz;
        bedVisible = true;
        vertDepthM = abs(vWorldPos.y - hit.y);
        vec4 clip = ashfoxWaterClip(hit.xyz);
        safeRefrUv = clip.xy / clip.w * 0.5 + 0.5;
      }
    }
  }
  float viewPathM = vertDepthM / (fallMask > 0.5 ? max(abs(dot(ray, surfN)), 0.001) : down);
  float shoreDepthM = uHasDepth > 0.5 ? boundaryM : vertDepthM;
  float clarity = clamp(uClarity, 0.0, 1.0);

  float skyAccess = clamp(vSkyAccess, 0.0, 1.0);
  float waterCloudTrans = ashfoxSampleCloudTransmittanceField(
    uCloudFieldTex,
    uCloudFieldWindow,
    uCloudFieldReady,
    vWorldPos,
    L,
    uCloudAltitude,
    uCloudCoverage,
    uCloudDensity,
    uCloudContrast,
    uCloudStorm,
    uCloudTime,
    uCloudWindDir,
    uCloudWindSpeed
  );
  vec3 sunIrrad = ASHFOX_WATER_EXPOSURE * uSunColor * skyAccess * waterCloudTrans;
  float rainOvercast = clamp(uRainIntensity * 0.55 + uWetness * 0.15, 0.0, 0.65);
  // Keep indirect hemisphere skylight strictly separate from direct cloud-shadow transmittance.
  vec3 ambientIrrad = ASHFOX_WATER_EXPOSURE * uSkyIrradiance * skyAccess;
  vec3 extinction = mix(uWaterShoreAbsorbCoeff, uWaterAbsorbCoeff, smoothstep(0.25, 2.5, shoreDepthM));
  float sinSunSq = max(1.0 - max(L.y, 0.0) * max(L.y, 0.0), 0.0);
  float cosSunWater = sqrt(max(1.0 - sinSunSq / (ASHFOX_WATER_IOR * ASHFOX_WATER_IOR), 0.06));
  float sunPathM = vertDepthM / cosSunWater;
  vec3 inScatter = ashfoxWaterSingleScatter(uWaterShallowCol, sunIrrad * clamp(L.y, 0.0, 1.0), ambientIrrad);
  vec3 refrBedCol = bedVisible ? texelFetch(uSceneColorMap, ivec2(safeRefrUv * vec2(textureSize(uSceneColorMap, 0))), 0).rgb : inScatter;

  float reflAccess = ashfoxWaterReflectionAccess(skyAccess);
  float fresnel = ashfoxSchlickFresnel(max(dot(N, V), 0.0), ASHFOX_WATER_F0);
  vec3 R = reflect(-V, N);
  // A wave facet pointing back into the water is masked by its neighbours.
  // Resolve that lobe against the geometric surface, never a horizontal ray.
  if (!below && fallMask < 0.5 && R.y < V.y) {
    R = normalize(mix(reflect(-V, surfN), R, smoothstep(0.0, max(V.y, 0.001), R.y)));
  }
  vec3 ssrRgb = vec3(0.0);
  float ssrConf = 0.0;
  float hitT = 0.0;
  float ssrGain = clamp(uSsrWeight, 0.0, 1.0);
  if (uHasSceneDepth > 0.5 && uHasExternalSsr > 0.5 && ssrGain > 0.001) {
    vec4 traced = traceWaterReflection(vWorldPos, R, screenUv, cone, hitT);
    ssrRgb = traced.rgb;
    ssrConf = traced.a * ssrGain;
  }
  vec3 envMiss = vec3(0.0);
  if (below) {
    float travel = boundaryM / max(-R.y, 0.001);
    envMiss = ASHFOX_WATER_EXPOSURE * uAshfoxWaterScatter;
    if (ssrConf < 0.999 && boundaryM > 0.0 && R.y < 0.0) {
      // No bed texel may be visible when looking steeply up. Estimate
      // diffuse return from the body's albedo and light reaching the bed.
      envMiss = ashfoxWaterSingleScatter(uWaterShallowCol,
        sunIrrad * max(L.y, 0.0) * ashfoxBeerLambert(extinction, boundaryM / cosSunWater),
        ambientIrrad * ashfoxBeerLambert(extinction, boundaryM));
      vec4 clip = uSceneProjection * (viewMatrix * vec4(vWorldPos + R * travel, 1.0));
      if (uHasSceneDepth > 0.5 && clip.w > 0.0) {
        vec2 uv = waterReflectionUv(clip, true);
        float raw = texture2D(uSceneDepthMap, uv).r;
        if (waterRawDepthValid(raw) && waterScenePosition(uv, raw, uSceneProjectionInverse).y < vWorldPos.y) {
          envMiss = waterBedReflection(uv, travel, cone);
        }
      }
    }
    envMiss = ashfoxWaterPath(envMiss, travel, ASHFOX_WATER_EXPOSURE);
    ssrRgb = ashfoxWaterPath(ssrRgb, hitT, ASHFOX_WATER_EXPOSURE);
  } else if (ssrConf < 0.999) {
    envMiss = ASHFOX_WATER_EXPOSURE * ashfoxWaterReflectionMiss(vWorldPos, R, sampleEnvReflection(R) * reflAccess);
  }
  vec3 refl = mix(envMiss, ssrRgb, ssrConf);
  float reflWeight = clamp(fresnel, 0.0, 1.0);

  vec3 wState = evalWaterWeatherState();
  float clearSkyGate = waterCloudTrans * (1.0 - rainOvercast * 0.85) * (1.0 - wState.y * 0.92);
  vec3 col;
  float alpha = 1.0;
  // Opaque presets close the refracted window even with a precomposited background.
  float minAlpha = uBodyEmission[vWaterBody].w;
  float transparent = 1.0 - step(1.0, minAlpha);
  if (below) {
    float window = transparent * smoothstep(critical, critical + width, incident)
                 * (1.0 - ashfoxSchlickFresnel(dot(ray, refrN), ASHFOX_WATER_F0));
    vec3 surface = refl;
    if (window > 0.0) surface = mix(refl, bedVisible ? refrBedCol : ASHFOX_WATER_EXPOSURE * sampleEnvReflection(ray), window);
    float gain = uGodRayStrength / ASHFOX_DEFAULT_GOD_RAY_STRENGTH;
    float shafts = uDaylight > 0.002 ? waterUnderwaterRays(worldXZ, t, L.y, clearSkyGate * (1.0 - fallMask), gain) : 0.0;
    // Across the air-to-water interface, transmitted radiance scales with n².
    float solarTransmission = 1.0 - ashfoxSchlickFresnel(max(L.y, 0.0), ASHFOX_WATER_F0);
    surface += uWaterShallowCol * sunIrrad * shafts * (0.35 + 0.65 * window)
             * solarTransmission * (ASHFOX_WATER_IOR * ASHFOX_WATER_IOR);
    col = ashfoxWaterPath(surface, dist, ASHFOX_WATER_EXPOSURE);
  } else {
    vec3 transmit = transparent * ashfoxWaterTransmittance(extinction, viewPathM, sunPathM);
    vec3 body = uHasSceneDepth > 0.5 ? ashfoxBeerLambertBody(refrBedCol, inScatter, transmit) : inScatter * (1.0 - transmit);
    float causticDistFade = ashfoxWaterCausticDistanceFade(dist);
    float causticGain = max(uCausticsStrength, 0.0) / ASHFOX_DEFAULT_CAUSTICS_STRENGTH;
    if (uHasSceneDepth > 0.5 && uDaylight > 0.002 && vertDepthM > 0.0 && L.y > 0.0 && causticDistFade > 0.0 && clearSkyGate > 0.002 && fallMask < 0.999 && reflWeight < 0.92) {
      // Refracted bed samples already carry camera exposure. Focus only the
      // directional share of incident light, a dimensionless fraction.
      vec3 beam = uSunColor * waterCloudTrans;
      vec3 sunShare = beam / max(beam + uSkyIrradiance, vec3(1e-6));
      vec3 causticRgb = transmit * sunShare * skyAccess;
      float causticVis = max(causticRgb.r, max(causticRgb.g, causticRgb.b)) * (1.0 - reflWeight) * clearSkyGate * (1.0 - fallMask) * causticGain * clamp(L.y, 0.0, 1.0) * causticDistFade;
      if (causticVis > 0.002) {
        float causticOct = dist > 8.0 ? min(uWaterCausticOctaves, 1.0) : uWaterCausticOctaves;
        vec3 rawCaustics = ashfoxWaterSunCaustics(bedWorldPos, vWorldPos.y, L, t, causticGain, extinction, causticOct);
        float causticWeight = clearSkyGate * (1.0 - fallMask) * causticDistFade * smoothstep(0.002, 0.012, causticVis);
        vec3 causticAdd = min(
          waterBedCausticLight(rawCaustics, sunShare, extinction, viewPathM) * refrBedCol,
          sunIrrad * transmit * 0.65
        );
        body += causticAdd * causticWeight;
      }
    }

    float sssWeight = clamp(vWaveCrest * 0.75 + crestMask * 0.95 + fallMask * 0.45, 0.0, 1.2);
    body += ashfoxWaterSss(V, L, sunIrrad, uWaterSssTint, sssWeight * (0.35 + 0.65 * clarity));

    float surfaceAlpha;
    if (uHasSceneDepth > 0.5) {
      surfaceAlpha = ashfoxWaterSurfaceAlpha(transmit, reflWeight, 0.0);
      col = ashfoxWaterComposite(body, refl, transmit, reflWeight, surfaceAlpha, 1.0);
    } else {
      float bodyOpacity = 1.0 - min(transmit.r, min(transmit.g, transmit.b));
      float f = clamp(reflWeight, 0.0, 1.0);
      surfaceAlpha = clamp(bodyOpacity + f * (1.0 - bodyOpacity), 0.0, 1.0);
      col = (refl * f + body * (1.0 - f)) / max(surfaceAlpha, 0.001);
    }

    float waterR2 = uWaterRoughness * uWaterRoughness;
    float spec;
    if (uAerialSunDir.y < 0.0) {
      // Half angles map the apparent disc onto wave slopes. Use the GGX slope
      // marginal across the streak, weighted by projected incident flux. The
      // unresolved wave variance already accounts for the pixel footprint.
      const float halfRadius = 0.5 * 0.00465;
      float variance = waterR2 * waterR2 + waveVar + halfRadius * halfRadius;
      vec3 H = normalize(V + L);
      float nh = clamp(dot(N, H), 0.0, 1.0);
      float d = 1.0 - nh * nh + variance;
      spec = max(dot(N, L), 0.0) * variance / (2.0 * d * sqrt(d));
      fresnel = ashfoxSchlickFresnel(max(dot(V, H), 0.0), ASHFOX_WATER_F0);
    } else {
      float effRough = clamp(sqrt(sqrt(waterR2 * waterR2 + waveVar)), uWaterRoughness, max(uWaterRoughness, 0.42));
      spec = ashfoxGgxToksvigSpec(N, V, L, effRough, dist, vec2(uToksvigDistM, uToksvigRoughnessGain));
    }
    float sunGlintGate = clamp(clearSkyGate * (1.0 - wState.y), 0.0, 1.0);
    col += sunIrrad * sunGlintGate * (spec * fresnel);

    float foamBandM = uFoamBandWidthM;
    float foam;
    if (fallMask > 0.5) {
      // Air entrained in the sheet scatters skylight even against a dark bank.
      vec3 scatter = uFoamColor * ashfoxBeerLambert(extinction, vertDepthM) * ambientIrrad;
      col = mix(col, scatter, uFoamStrength * 0.48);
      vec2 lane = vec2(vUv.x, travel - t * uFlowSpeed * 2.8);
      float ribbons = 0.21 * waterLane(lane, 2.0, footprint)
                    + 0.39 * waterLane(lane, 5.0, footprint)
                    + 0.66 * waterLane(lane, 12.0, footprint);
      float rim = max(1.0 - smoothstep(0.0, 0.55, drop), 1.0 - smoothstep(0.0, 1.6, foot));
      float churn = waterChurn(vec2(vUv.x, drop), rim, t, footprint);
      foam = step(0.5, uFoamStyle) * uFoamStrength * (ribbons + rim * 0.32 + churn);
    } else {
      foam = ashfoxWaterFoam(foamDepth, vUv.x, worldXZ - drift * t, t, crestMask, uFoamStyle, uFoamStrength, foamBandM, uFoamPersistenceS) * (0.35 + 0.65 * distNormFade);
      float edge = max(impactMask, crestMask * 0.7);
      if (edge > 0.0 && uFoamStyle > 0.0) foam += uFoamStrength * (0.7 * edge + 2.5 * waterChurn(worldXZ, edge, t, footprint));
    }
    float foamMix = clamp(foam * 0.68, 0.0, 0.68);
    vec3 foamCol = uFoamColor * ashfoxWaterIrradiance(ambientIrrad, sunIrrad, max(dot(surfN, L), L.y * fallMask));
    col = mix(col, foamCol, foamMix);
    float cascadeSheetAlpha = clamp(mix(ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX, foam), ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX);
    float planeAlpha = max(max(surfaceAlpha, uBodyShallow[vWaterBody].w), foam * 0.52);
    alpha = ashfoxWaterCompositeAlpha(max(minAlpha, mix(planeAlpha, cascadeSheetAlpha, fallMask)), uHasSceneDepth);

    vec4 vAshfoxAerial = worldFog(vWorldPos, vSkyAccess);
    col = mix(col, ASHFOX_WATER_EXPOSURE * vAshfoxAerial.rgb, vAshfoxAerial.a);
  }

  col = max(col, vec3(0.0));
  if (uHasSceneDepth > 0.5) {
    // Refracted bed + Beer-Lambert + single reflection + sun spec are already composited;
    // write opaque alpha=1.0 so NormalBlending preserves water and downstream post keeps valid alpha.
    alpha = 1.0;
  }
  vec3 emission = uBodyEmission[vWaterBody].rgb;
  if (dot(emission, emission) > 0.0) {
    // Compression crowds the cooled skin at the outlet. Shear opens fissures at the lip.
    float compression = 1.0 - smoothstep(0.0, 2.0, foot);
    vec2 faceUv = vec2(vUv.x, travel * 1.9 - compression * 1.5 - t * uFlowSpeed * 1.5);
    vec2 film = mix(worldXZ - drift * t, faceUv, fallMask);
    vec2 cell = floor(film * 16.0) / 16.0;
    float ridge = ashfoxValueNoise(cell * 1.65) + 0.32 * ashfoxValueNoise(cell * 4.5);
    float opening = mix(impactMask, 1.0 - smoothstep(0.0, 1.25, drop), fallMask);
    float crust = smoothstep(0.03, 0.225, abs(ridge - 0.65) - opening * 0.06);
    vec3 transmission = ashfoxBeerLambert(uWaterAbsorbCoeff, crust * 0.54);
    col = mix(col, col * sqrt(transmission), minAlpha) + emission * transmission;
  }
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
