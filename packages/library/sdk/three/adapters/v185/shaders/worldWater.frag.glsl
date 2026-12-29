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
varying float vMarine;
varying float vSkyAccess;
varying float vSkyExposure;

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
// @ashfox:generated-start waterOptics
// Generated from packages/library/sdk/shader-core/waterOptics.core.glsl (glsl); do not edit.
// Physically based water optics: Beer-Lambert extinction, sun/sky irradiance, Schlick Fresnel, GGX + Toksvig.
vec3 ashfoxBeerLambert(vec3 extinctionPerMeter, float depthMeters) {
  return exp(-extinctionPerMeter * max(depthMeters, 0.0));
}

// Per-channel Beer-Lambert transmittance over the view and refracted sun paths.
vec3 ashfoxWaterTransmittance(vec3 rgbExtinction, float viewPathM, float sunPathM) {
  vec3 ext = max(rgbExtinction, vec3(0.0));
  return exp(-ext * (max(viewPathM, 0.0) + max(sunPathM, 0.0)));
}

// Single-scatter equilibrium radiance from scatter albedo and sun/sky irradiance.
vec3 ashfoxWaterSingleScatter(vec3 scatterAlbedo, vec3 sunIrradiance, vec3 skyIrradiance) {
  return max(scatterAlbedo, vec3(0.0)) * (max(skyIrradiance, vec3(0.0)) + max(sunIrradiance, vec3(0.0)));
}

float ashfoxSchlickFresnel(float cosTheta, float f0) {
  float m = 1.0 - clamp(cosTheta, 0.0, 1.0);
  float m2 = m * m;
  return f0 + (1.0 - f0) * m2 * m2 * m;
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

vec3 softShoulderCap(vec3 col, float cap) {
  float lum = max(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  float knee = 0.78;
  if (lum <= knee) {
    return col;
  }
  float excess = lum - knee;
  float span = cap - knee;
  float compressed = knee + span * (excess / (excess + span));
  return col * (compressed / lum);
}

vec3 waterBedCausticLight(vec3 caustics, vec3 sunIrrad, vec3 extinction, float viewPathM) {
  return caustics * sunIrrad * ashfoxBeerLambert(extinction, viewPathM);
}

float ashfoxWaterReflectionAccess(float skyAccess) {
  return clamp(skyAccess, 0.0, 1.0);
}

vec3 ashfoxWaterIrradiance(vec3 skyIrradiance, vec3 sunIrradiance, float sunNdotL) {
  return skyIrradiance + sunIrradiance * clamp(sunNdotL, 0.0, 1.0);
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
  return clamp(opacity + clamp(reflectance, 0.0, 1.0) * (1.0 - opacity), minAlpha, 1.0);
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
// @ashfox:generated-end waterOptics
// @ashfox:generated-start waterSurface
// Generated from packages/library/sdk/shader-core/waterSurface.core.glsl (glsl); do not edit.
// Water surface kernels: sun-driven cellular caustics, and procedural foam.
// Requires noise and waterOptics.

// Single-octave cellular Voronoi ridge pattern for sun-driven caustics.
float ashfoxWaterCausticCell(vec2 p, float time) {
  vec2 cellBase = floor(p);
  vec2 fracP = fract(p);
  float minDistSq = 4.0;
  for (int iy = 0; iy < 3; iy++) {
    for (int ix = 0; ix < 3; ix++) {
      vec2 offset = vec2(float(ix) - 1.0, float(iy) - 1.0);
      vec2 cell = cellBase + offset;
      float h1 = ashfoxHash21(cell);
      float h2 = ashfoxHash21(cell + vec2(37.2, 17.9));
      vec2 jitter = vec2(sin(time * 0.9 + h1 * 6.2831853), cos(time * 0.8 + h2 * 6.2831853)) * 0.38;
      vec2 delta = offset + vec2(0.5, 0.5) + jitter - fracP;
      minDistSq = min(minDistSq, dot(delta, delta));
    }
  }
  return pow(clamp(sqrt(minDistSq) * 1.15, 0.0, 1.0), 3.2);
}

// Animated pattern in water-surface coordinates, also visible from below.
float ashfoxWaterCausticPattern(vec2 surfXZ, float time, float octaves) {
  float c0 = ashfoxWaterCausticCell(surfXZ * 0.85 + vec2(time * 0.08, -time * 0.06), time);
  float pattern = c0;
  if (octaves >= 1.5) {
    float c1 = ashfoxWaterCausticCell(surfXZ * 1.65 + vec2(-time * 0.11, time * 0.09) + vec2(11.3, 7.1), time * 1.25);
    pattern = c0 * 0.62 + c1 * 0.38;
  }
  return pattern;
}

// Distance fade for Voronoi bed caustics: full detail within 24 m, skipped beyond 64 m.
float ashfoxWaterCausticDistanceFade(float viewDistM) {
  return 1.0 - smoothstep(24.0, 64.0, viewDistM);
}

// Sun-driven bed caustics: Snell-projects bedWorld to surfaceY along refracted sunDir (n = 1.333),
// evaluates 1 or 2 cellular octaves, and scales by sun N.L, daylight, and sun-path Beer-Lambert.
vec3 ashfoxWaterSunCaustics(vec3 bedWorld, float surfaceY, vec3 sunDir, float time, float strength, vec3 rgbExtinction, float octaves) {
  float depthM = surfaceY - bedWorld.y;
  if (depthM <= 0.0 || strength <= 0.0 || sunDir.y <= 0.0) {
    return vec3(0.0);
  }
  float sunNdotL = clamp(sunDir.y, 0.0, 1.0);
  float daylight = smoothstep(0.0, 0.22, sunDir.y);
  vec2 refrHoriz = sunDir.xz * 0.7501875;
  float refrY = sqrt(max(1.0 - dot(refrHoriz, refrHoriz), 0.06));
  float sunPathM = depthM / refrY;
  vec2 surfXZ = bedWorld.xz + refrHoriz * sunPathM;
  float pattern = ashfoxWaterCausticPattern(surfXZ, time, octaves);
  float shoreFade = smoothstep(0.0, 0.06, depthM);
  vec3 sunTransmit = ashfoxBeerLambert(max(rgbExtinction, vec3(0.0)), sunPathM);
  return sunTransmit * (pattern * strength * sunNdotL * daylight * shoreFade);
}

// Procedural vertical-depth contact and cascade/rapids foam; zero in open deep water away from cascades.
float ashfoxWaterFoam(float vertDepthM, vec2 flowUv, float time, float cascadeMask, float style, float strength, float bandM, float persistenceS) {
  if (style < 0.5 || strength <= 0.0) {
    return 0.0;
  }
  float depth = max(vertDepthM, 0.0);
  float band = max(bandM, 0.02);
  float drift = 1.0 / clamp(persistenceS / 1.8, 0.25, 2.5);
  float isSurf = smoothstep(1.0, 2.0, style) * (1.0 - smoothstep(2.0, 3.0, style));
  float isRapids = smoothstep(2.0, 3.0, style);
  float contactMask = 1.0 - smoothstep(0.0, band, depth);
  float crestThresh = 0.48 - isRapids * 0.16;
  float crestEnv = smoothstep(crestThresh, 0.92, clamp(cascadeMask, 0.0, 1.0));
  if (contactMask <= 0.0 && crestEnv <= 0.0) {
    return 0.0;
  }
  float n1 = ashfoxValueNoise(flowUv * 4.5 + vec2(time * 0.26, -time * 0.19) * drift);
  float contactFoam = 0.0;
  if (contactMask > 0.0) {
    float n2 = ashfoxValueNoise(flowUv * 11.0 - vec2(time * 0.17, time * 0.14) * drift);
    float innerEdge = 1.0 - smoothstep(0.0, band * 0.32, depth);
    contactFoam = contactMask * smoothstep(0.38, 0.80, n1 * 0.55 + n2 * 0.45 + innerEdge * 0.42);
  }
  float crestFoam = crestEnv > 0.0 ? crestEnv * smoothstep(0.42, 0.78, n1) * (0.45 + isRapids * 0.55) : 0.0;
  float combined = max(contactFoam * (1.0 + isSurf * 0.30), crestFoam);
  return clamp(combined * strength, 0.0, 1.0);
}

float waterUnderwaterRays(vec2 surfaceXZ, float time, float sunY, float clearSkyGate, float strength) {
  float daylight = smoothstep(0.0, 0.22, sunY);
  if (strength <= 0.0 || daylight <= 0.0 || clearSkyGate <= 0.001) {
    return 0.0;
  }
  return ashfoxWaterCausticPattern(surfaceXZ, time, 1.0) * daylight * clearSkyGate * strength;
}
// @ashfox:generated-end waterSurface
// @ashfox:generated-start wetness
// Generated from packages/library/sdk/shader-core/wetness.core.glsl (glsl); do not edit.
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

vec2 ashfoxWetRingLayerGrad(vec2 worldXZ, float t, float scale, float speed, float freq) {
  vec2 uv = worldXZ * scale;
  vec2 cell = floor(uv);
  vec2 local = fract(uv);
  vec2 grad = vec2(0.0, 0.0);
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec2 offset = vec2(float(dx), float(dy));
      vec2 id = cell + offset;
      float h0 = ashfoxHash21(id);
      float h1 = ashfoxHash21(id + vec2(17.13, 31.7));
      float h2 = ashfoxHash21(id + vec2(43.9, 11.4));
      float cycle = t * speed * (0.85 + 0.30 * h1) + h2;
      float age = fract(cycle);
      float dropSeed = floor(cycle);
      vec2 center = offset + vec2(
        0.2 + 0.6 * ashfoxHash21(id + vec2(dropSeed * 3.17, 1.3)),
        0.2 + 0.6 * ashfoxHash21(id + vec2(7.7, 19.3 + dropSeed * 5.23))
      );
      vec2 delta = local - center;
      float dist = length(delta);
      // Max radius 0.72 + half-width 0.18 = 0.90 stays strictly inside the 3x3 cell margin (> 1.18),
      // guaranteeing C1 continuity across tile and chunk boundaries.
      float radius = age * 0.72;
      float band = dist - radius;
      float ageEnv = smoothstep(0.0, 0.08, age) * (1.0 - age) * (1.0 - age);
      float radialEnv = 1.0 - smoothstep(0.0, 0.18, abs(band));
      radialEnv *= radialEnv;
      float centerFade = smoothstep(0.0, 0.06, dist);
      vec2 radialDir = delta / max(dist, 0.001);
      float amp = (0.55 + 0.45 * h0) * ageEnv * radialEnv * centerFade;
      grad += radialDir * (sin(band * freq) * amp);
    }
  }
  return grad;
}

vec3 ashfoxWetRippleNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.0 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float scale = clamp(frequencySpeed.x * 0.16, 0.45, 2.2);
  float speed = frequencySpeed.y;
  vec2 grad = ashfoxWetRingLayerGrad(worldXZ, time, scale, speed, 34.0) * 0.68
    + ashfoxWetRingLayerGrad(worldXZ + vec2(3.71, 5.19), time + 0.37, scale * 1.55, speed * 1.27, 40.0) * 0.32;
  float amp = rain * 0.22;
  return normalize(vec3(grad.x * amp, 1.0, grad.y * amp));
}

// Shared pooled-film world normal starting from flattened (0, 1, 0),
// filtered smoothly by world-space pixel footprint so distant films stay calm.
vec3 ashfoxWetPoolNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed, float footprint) {
  float rain = clamp(rainIntensity, 0.0, 1.0);
  if (rain <= 0.001 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float filterFade = 1.0 - smoothstep(0.08, 0.42, max(footprint, 0.0));
  if (filterFade <= 0.001) {
    return vec3(0.0, 1.0, 0.0);
  }
  vec3 ripN = ashfoxWetRippleNormal(worldXZ, time, rain, frequencySpeed);
  return normalize(mix(vec3(0.0, 1.0, 0.0), ripN, vec3(clamp(rain * 0.65 * filterFade, 0.0, 1.0))));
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

// Extend the last visible depth along a silhouette instead of fading a
// building or the submerged bed into a sky sample at the viewport edge.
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
    float rayZ = -samplePos.z;
    if (rayZ <= 0.1) break;
    vec4 clip = uSceneProjection * vec4(samplePos, 1.0);
    if (clip.w <= 0.001) break;
    if (uAshfoxUnderwater > 0.5 && any(greaterThan(abs(clip.xy), vec2(clip.w)))) break;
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
            if (mc.w <= 0.001) { hi = mid; continue; }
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
            // Use the outer end of the crossing interval. When it leaves
            // the view, the packed bed already owns the entire reflected ray.
            vec2 edge = min(uv, 1.0 - uv);
            hitThicknessConf = candConf * (uAshfoxUnderwater > 0.5 ? smoothstep(0.0, 0.08, min(edge.x, edge.y)) : 1.0);
            break;
          }
        }
        sawOcclusion = true;
      }
      prevInFront = inFront;
    }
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

  float flowSpd = length(vFlow);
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
    // The unshifted sample has to pass the same visibility test as the bent ray.
    float depth = texture2D(uSceneDepthMap, screenUv).r;
    if (waterRawDepthValid(depth) && linearizeSceneDepth(depth) > vViewZ) {
      vec3 center = waterScenePosition(screenUv, depth, uSceneProjectionInverse);
      if ((vWorldPos.y - center.y) * side > 0.0 || fallMask > 0.5) {
        bedWorldPos = center;
        bedVisible = true;
        if (fallMask < 0.5) vertDepthM = abs(vWorldPos.y - center.y);
      }
    }
    if (vertDepthM > 0.0 && fallMask < 0.5 && ray.y * side < 0.0) {
      // Without a visible aerial surface, project the transmitted direction
      // at infinity. Packed bed depth cannot supply a height above water.
      vec4 target = below && !bedVisible ? vec4(ray, 0.0) : vec4(vWorldPos + ray * (vertDepthM / down), 1.0);
      vec4 projected = uSceneProjection * (viewMatrix * target);
      vec2 uv = projected.xy / projected.w * 0.5 + 0.5;
      if (projected.w > 0.0 && ashfoxWaterUvInside(uv, 0.0)) {
        float raw = texture2D(uSceneDepthMap, uv).r;
        if (waterRawDepthValid(raw) && linearizeSceneDepth(raw) > vViewZ) {
          vec3 hit = waterScenePosition(uv, raw, uSceneProjectionInverse);
          if ((vWorldPos.y - hit.y) * side > 0.0 && dot(hit - vWorldPos, ray) > 0.0) {
            safeRefrUv = uv;
            bedWorldPos = hit;
            vertDepthM = abs(vWorldPos.y - hit.y);
            bedVisible = true;
          }
        }
      }
    }
  }
  float viewPathM = vertDepthM / (fallMask > 0.5 ? max(abs(dot(ray, surfN)), 0.001) : down);
  float shoreDepthM = uHasDepth > 0.5 ? boundaryM : vertDepthM;
  float clarity = clamp(uClarity, 0.0, 1.0);

  float marine = clamp(vMarine, 0.0, 1.0);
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
      float motion = max(flowSpd * uFlowSpeed, marine * step(1.5, uFoamStyle));
      foam = ashfoxWaterFoam(vUv.x, worldXZ - drift * t, t, crestMask, uFoamStyle, uFoamStrength, foamBandM, uFoamPersistenceS) * (0.35 + 0.65 * distNormFade);
      foam *= clamp(motion, 0.0, 1.0) * (1.0 - smoothstep(foamBandM, max(0.001, 2.0 * foamBandM), shoreDepthM));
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
