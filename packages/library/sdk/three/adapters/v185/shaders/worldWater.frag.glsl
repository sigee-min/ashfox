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
uniform float uWaterCausticOctaves;
uniform float uCausticsStrength;
uniform float uGodRayStrength;
uniform float uUnderwaterClarity;
uniform float uHasRippleMap;
uniform sampler2D uRippleMap;
uniform float uHasEnvMap;
uniform sampler2D uEnvMap;
uniform float uEnvMapValidity;
uniform float uReflTemporalValid;
uniform float uHasSceneDepth;
uniform sampler2D uSceneColorMap;
uniform sampler2D uSceneDepthMap;
uniform float uHasExternalSsr;
uniform sampler2D uSsrColorMap;
uniform float uSsrWeight;
uniform mat4 uSceneProjection;
uniform mat4 uSceneProjectionInverse;
uniform vec2 uResolution;
uniform float uIsUnderwater;
uniform float uHasDepth;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uHorizonColor;
uniform vec3 uWaterShallowCol;
uniform vec3 uWaterAbsorbCoeff;
uniform vec3 uWaterShoreAbsorbCoeff;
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

vec2 waterOpticalDepths(vec3 surfaceWorld, vec3 bedWorld) {
  vec3 waterPath = bedWorld - surfaceWorld;
  return vec2(sqrt(dot(waterPath, waterPath)), max(-waterPath.y, 0.0));
}

vec3 waterBedCausticLight(vec3 caustics, vec3 sunIrrad, vec3 extinction, float viewPathM) {
  return caustics * sunIrrad * ashfoxBeerLambert(extinction, viewPathM);
}

vec3 ashfoxWaterSkyFallback(vec3 dir, vec3 sunDir, vec3 horizonColor, vec3 skyColor, vec3 sunColor) {
  float h = clamp(dir.y, 0.0, 1.0);
  vec3 skyCol = mix(horizonColor, skyColor, pow(h, 0.55));
  float sunDot = max(dot(normalize(dir), sunDir), 0.0);
  return skyCol + sunColor * (pow(sunDot, 16.0) * 0.16);
}

float ashfoxWaterReflectionAccess(float skyAccess) {
  return smoothstep(0.25, 0.35, skyAccess);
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
// @ashfox:generated-end waterOptics
// @ashfox:generated-start waterSurface
// Generated from packages/library/sdk/shader-core/waterSurface.core.glsl (glsl); do not edit.
// Water surface kernels: thickness-scaled refraction, sun-driven cellular caustics, and procedural foam.
// Requires noise and waterOptics.

// Screen-space refraction offset in pixels: grows with water thickness, clamped to maxPx, zero at contact.
vec2 ashfoxWaterRefractOffset(vec3 normalTS, float thicknessM, float strength, float maxPx) {
  float t = max(thicknessM, 0.0);
  float s = max(strength, 0.0);
  float cap = max(maxPx, 0.0);
  if (t <= 0.0 || s <= 0.0 || cap <= 0.0) {
    return vec2(0.0, 0.0);
  }
  float depthScale = 1.0 - exp(-t * 0.85);
  vec2 raw = normalTS.xz * (depthScale * s * cap);
  float len = sqrt(dot(raw, raw));
  if (len > cap) {
    return raw * (cap / len);
  }
  return raw;
}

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
  float speed = frequencySpeed.y * 0.65;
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

vec3 sampleRipple(vec2 uv, float gain) {
  if (uHasRippleMap > 0.5) {
    vec3 m = texture2D(uRippleMap, uv).xyz * 2.0 - 1.0;
    return normalize(vec3(m.x * gain, 1.0, m.y * gain));
  }
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  vec2 g0 = smoothRippleGrad(uv * 5.0);
  vec2 g1 = smoothRippleGrad(rot * uv * 9.3 + vec2(13.7, 7.3)) * rot;
  vec2 grad = g0 * 0.65 + g1 * 0.35;
  float k = -gain * 0.36;
  return normalize(vec3(grad.x * k, 1.0, grad.y * k));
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
  float clearSkyLum = max(dot(mix(uHorizonColor, uSkyColor, pow(h, 0.55)), vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  vec3 clearSky = mix(uHorizonColor, uSkyColor, pow(h, 0.55));
  float cloudTintLum = mix(clearSkyLum * 0.85, clearSkyLum * 0.62, haze);
  vec3 overcastClearFallback = mix(clearSky, vec3(cloudTintLum), overcast * 0.82);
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

bool ashfoxWaterRefrDepthValid(float refrViewZ, float waterViewZ, float biasM) {
  return refrViewZ > 0.0 && refrViewZ < 1000000.0 && refrViewZ >= waterViewZ - biasM;
}

bool waterRawDepthValid(float rawDepth) {
  #ifdef USE_REVERSED_DEPTH_BUFFER
    return rawDepth > 0.000001 && rawDepth <= 1.0;
  #else
    return rawDepth >= 0.0 && rawDepth < 0.999999;
  #endif
}

// Organic domain-warped multi-scale directional wave slope (no corduroy stripes, no chunk resets).
vec2 evalDirectionalWaveSlope(vec2 worldXZ, float t, float amp, float footprint, out float outVar) {
  float fBroad = 1.0 - smoothstep(1.6, 7.0, footprint);
  float fMid = 1.0 - smoothstep(0.45, 2.4, footprint);
  vec2 warpUv = worldXZ * 0.14 + vec2(t * 0.07, -t * 0.05);
  float nA = ashfoxValueNoise(warpUv);
  float nB = ashfoxValueNoise(warpUv * 1.73 + vec2(11.3, 7.9) - vec2(t * 0.06, t * 0.09));
  vec2 p = worldXZ + vec2(nA - 0.5, nB - 0.5) * 3.8;
  vec2 d0 = vec2(0.939, 0.342);
  vec2 d1 = vec2(-0.423, 0.906);
  vec2 d2 = vec2(-0.788, -0.616);
  vec2 broad = d0 * (cos(dot(p, d0 * 0.42) - t * 0.95 + nA * 2.2) * 0.44);
  broad += d1 * (cos(dot(p, d1 * 0.67) - t * 1.28 + nB * 2.4 + 1.7) * 0.36);
  broad += d2 * (cos(dot(p, d2 * 0.91) - t * 1.54 + (nA - nB) * 1.9 + 3.1) * 0.24);
  vec2 d3 = vec2(0.574, -0.819);
  vec2 d4 = vec2(-0.966, 0.259);
  vec2 d5 = vec2(0.242, 0.970);
  vec2 mid = d3 * (cos(dot(p, d3 * 1.08) - t * 1.85 + nB * 2.1 + 0.8) * 0.26);
  mid += d4 * (cos(dot(p, d4 * 1.49) - t * 2.25 + nA * 1.9 + 2.5) * 0.20);
  mid += d5 * (cos(dot(p, d5 * 1.93) - t * 2.65 + (nA + nB) * 1.5 + 4.3) * 0.14);
  float scale = amp * 0.022;
  outVar = (1.0 - fBroad) * 0.010 * amp * amp + (1.0 - fMid) * 0.018 * amp * amp;
  return (broad * fBroad + mid * fMid * 0.82) * scale;
}

vec4 traceWaterReflection(vec3 worldPos, vec3 reflDir, vec2 screenUv) {
  vec3 viewPos = (viewMatrix * vec4(worldPos, 1.0)).xyz;
  float waterViewZ = -viewPos.z;
  vec3 reflV = normalize(mat3(viewMatrix) * reflDir);
  float angleConf = 1.0 - smoothstep(0.76, 0.96, reflV.z);
  if (angleConf <= 0.001) return vec4(0.0);
  float invSteps = 1.0 / 32.0;
  float prevT = 0.0;
  vec2 bestUv = vec2(-1.0);
  float bestRawD = 1.0;
  float hitT = 0.0;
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
    vec2 uv = (clip.xy / clip.w) * 0.5 + 0.5;
    if (!ashfoxWaterUvInside(uv, 0.002)) break;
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
            vec2 muv = (mc.xy / mc.w) * 0.5 + 0.5;
            if (!ashfoxWaterUvInside(muv, 0.002)) { hi = mid; continue; }
            float md = texture2D(uSceneDepthMap, muv).r;
            if (waterRawDepthValid(md) && -mp.z >= linearizeSceneDepth(md)) {
              hi = mid;
              bestUv = muv;
              bestRawD = md;
            } else {
              lo = mid;
            }
          }
          // Validate refined hit depth and surface height continuously; reject occluded/submerged hits.
          float refinedRayZ = -(viewPos.z + reflV.z * hi);
          float refinedSceneZ = linearizeSceneDepth(bestRawD);
          float refinedDiff = refinedRayZ - refinedSceneZ;
          float thickConf = 1.0 - smoothstep(thickness * 0.35, thickness, abs(refinedDiff));
          vec3 hitWorld = waterScenePosition(bestUv, bestRawD, uSceneProjectionInverse);
          float heightFade = smoothstep(0.0, 0.14, hitWorld.y - worldPos.y);
          float candConf = heightFade * thickConf;
          if (candConf > 0.001 && refinedSceneZ > 0.12) {
            didHit = true;
            hitT = hi;
            hitThicknessConf = candConf;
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
    vec2 edgeD = min(bestUv, 1.0 - bestUv);
    float edgeFade = smoothstep(0.002, 0.08, min(edgeD.x, edgeD.y));
    float distFade = 1.0 - smoothstep(105.0, 160.0, hitT);
    float conf = clamp(edgeFade * distFade * angleConf * hitThicknessConf, 0.0, 1.0);
    return vec4(texture2D(uSceneColorMap, bestUv).rgb, conf);
  }
  // Unoccluded sky continuity: project true infinity direction and feather depth silhouettes.
  if (!sawOcclusion) {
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

void main() {
  vec2 screenUv = clamp(gl_FragCoord.xy / max(uResolution, vec2(1.0)), vec2(0.001), vec2(0.999));
  float centerDepth = 1.0;
  float centerSceneZ = 0.0;
  float centerDepthOk = 0.0;
  if (uHasSceneDepth > 0.5) {
    centerDepth = texture2D(uSceneDepthMap, screenUv).r;
    if (waterRawDepthValid(centerDepth)) {
      centerSceneZ = linearizeSceneDepth(centerDepth);
      centerDepthOk = ashfoxWaterRefrDepthValid(centerSceneZ, vViewZ, 0.002) ? 1.0 : 0.0;
    }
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
  // Non-post fallback (no scene depth texture): use vertex depth or the documented 2.5 m constant.
  float fallbackDepthM = uHasDepth > 0.5 ? max(vDepth, 0.0) : 2.5;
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
  float chopGain = clamp(uChoppiness / 0.35, 0.35, 2.5);
  float flowBlend = smoothstep(0.02, 0.14, flowSpd);
  float footprint = max(length(dFdx(worldXZ)), length(dFdy(worldXZ)));
  float fineFade = 1.0 - smoothstep(0.05, 0.34, footprint);
  float gain = distNormFade * waveAmp * chopGain * 0.20 * fineFade;
  mat2 turn = mat2(0.8, 0.6, -0.6, 0.8);
  vec2 uvA = mix(baseUv * turn, baseUv, flowBlend);
  vec2 advA = flowOffset0 * flowBlend;
  vec2 advB = flowOffset1 * flowBlend;
  vec3 nA = sampleRipple(uvA * 1.45 - advA + vec2(t * 0.015, -t * 0.011), gain);
  vec2 uvB = mix(turn * baseUv * 2.37, baseUv * 1.85, flowBlend) - advB;
  float detailWeight = (1.0 - smoothstep(ASHFOX_TOKSVIG_DIST_M * 0.35, ASHFOX_TOKSVIG_DIST_M * 1.25, dist)) * fineFade;
  vec3 nB = detailWeight > 0.002
    ? sampleRipple(uvB + vec2(-t * 0.013, t * 0.018) + vec2(0.37, 0.61), gain)
    : vec3(0.0, 1.0, 0.0);
  nA.xz = mix(turn * nA.xz, nA.xz, flowBlend);
  nB.xz = mix(nB.xz * turn, nB.xz, flowBlend);
  vec3 tangN = normalize(mix(nA, nB, mix(0.38, pBlend, flowBlend) * detailWeight));
  float waveVar = (1.0 - fineFade) * 0.032 * waveAmp * waveAmp;
  if (isVert < 0.35) {
    float dirVar = 0.0;
    vec2 dirSlope = evalDirectionalWaveSlope(worldXZ, t, waveAmp * clamp(chopGain * 0.85, 0.55, 1.65), footprint, dirVar);
    tangN = normalize(vec3(tangN.x + dirSlope.x, tangN.y, tangN.z + dirSlope.y));
    waveVar += dirVar;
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

  float rainMask = distNormFade * fineFade * ashfoxWetSkyMask(vSkyExposure, uRainIntensity, ASHFOX_WET_DRY_CUTOFF) * (1.0 - fallMask) * (1.0 - isVert);
  if (rainMask > 0.001) {
    float ripT = uAshfoxRippleTime > 0.0 ? uAshfoxRippleTime : uTime;
    vec3 rainRipN = ashfoxWetRippleNormal(worldXZ, ripT, uRainIntensity, vec2(ASHFOX_WET_RIPPLE_FREQ, ASHFOX_WET_RIPPLE_SPEED));
    N = normalize(mix(N, rainRipN, clamp(rainMask * 0.20, 0.0, 0.20)));
  }

  float contactDepthM = uHasSceneDepth > 0.5 ? (centerDepthOk > 0.5 ? max(centerSceneZ - vViewZ, 0.0) : 0.0) : fallbackDepthM;
  vec2 safeRefrUv = screenUv;
  vec3 bedWorldPos = vWorldPos - vec3(0.0, fallbackDepthM, 0.0);
  if (uHasSceneDepth > 0.5) {
    float centerThicknessM = isOrthographic ? contactDepthM : contactDepthM * dist / max(vViewZ, 0.001);
    // Drive refraction with the combined wave + rain-ripple normal deflection relative to surfN.
    vec3 waveDelta = N - surfN;
    vec3 refrNormal = isVert < 0.35
      ? normalize(vec3(waveDelta.x, max(abs(N.y), 0.15), waveDelta.z))
      : tangN;
    vec2 refrOffsetPx = ashfoxWaterRefractOffset(refrNormal, centerThicknessM, uRefraction * mix(1.0, 0.75, fallMask), 10.0);
    float safeDepth = centerDepth;
    if (dot(refrOffsetPx, refrOffsetPx) > 0.0) {
      vec2 refrUvRaw = screenUv + refrOffsetPx / max(uResolution, vec2(1.0));
      // Reject offscreen coordinates, sky/invalid depth, foreground crossings, and dry banks above water.
      if (ashfoxWaterUvInside(refrUvRaw, 0.002)) {
        float refrDepth = texture2D(uSceneDepthMap, refrUvRaw).r;
        if (waterRawDepthValid(refrDepth)) {
          float refrViewZ = linearizeSceneDepth(refrDepth);
          if (ashfoxWaterRefrDepthValid(refrViewZ, vViewZ, 0.002)) {
            vec3 candidateBed = waterScenePosition(refrUvRaw, refrDepth, uSceneProjectionInverse);
            if (candidateBed.y <= vWorldPos.y + 0.002) {
              safeDepth = refrDepth;
              safeRefrUv = refrUvRaw;
              bedWorldPos = candidateBed;
            }
          }
        }
      }
    }
    if (safeRefrUv == screenUv) {
      if (centerDepthOk > 0.5) {
        bedWorldPos = waterScenePosition(screenUv, centerDepth, uSceneProjectionInverse);
      } else {
        bedWorldPos = vWorldPos;
      }
    }
  }
  vec2 opticalDepths = waterOpticalDepths(vWorldPos, bedWorldPos);
  float vertDepthM = opticalDepths.y;
  float cosView = max(abs(V.y), 0.08);
  float cosViewWater = sqrt(max(1.0 - max(1.0 - cosView * cosView, 0.0) * 0.5627813, 0.08));
  float viewPathM = uHasSceneDepth > 0.5 ? opticalDepths.x : vertDepthM / cosViewWater;
  float clarity = clamp(uClarity, 0.05, 0.99);

  float marine = clamp(vMarine, 0.0, 1.0);
  float skyAccess = clamp(vSkyAccess, 0.03, 1.0);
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
  vec3 sunIrrad = ashfoxSunIrradiance(uSunColor, L.y) * skyAccess * waterCloudTrans;
  float rainOvercast = clamp(uRainIntensity * 0.55 + uWetness * 0.15, 0.0, 0.65);
  float daylightScale = mix(0.35, 1.0, clamp(uDaylight, 0.0, 1.0));
  vec3 skyIrradBase = length(uSkyIrradiance) > 0.001 ? uSkyIrradiance : mix(uHorizonColor, uSkyColor, 0.5);
  // Keep indirect hemisphere skylight strictly separate from direct cloud-shadow transmittance.
  vec3 ambientIrrad = skyIrradBase * skyAccess * daylightScale * (1.0 - rainOvercast * 0.35);
  vec3 directSunIrrad = sunIrrad * (1.0 - rainOvercast * 0.65);
  vec3 extinction = mix(uWaterShoreAbsorbCoeff, uWaterAbsorbCoeff, max(marine, smoothstep(0.25, 2.5, vertDepthM)));
  float sinSunSq = max(1.0 - max(L.y, 0.0) * max(L.y, 0.0), 0.0);
  float cosSunWater = sqrt(max(1.0 - sinSunSq * 0.5627813, 0.06));
  float sunPathM = vertDepthM / cosSunWater;
  vec3 transmit = ashfoxWaterTransmittance(extinction, viewPathM, sunPathM);
  vec3 inScatter = ashfoxWaterSingleScatter(uWaterShallowCol, directSunIrrad * clamp(L.y, 0.0, 1.0), ambientIrrad);
  vec3 refrBedCol = vec3(0.0);
  vec3 body;
  if (uHasSceneDepth > 0.5) {
    refrBedCol = texture2D(uSceneColorMap, safeRefrUv).rgb;
    body = ashfoxBeerLambertBody(refrBedCol, inScatter, transmit);
  } else {
    body = inScatter * (1.0 - transmit);
  }

  float reflAccess = ashfoxWaterReflectionAccess(skyAccess);
  float fresnel = ashfoxSchlickFresnel(max(dot(N, V), 0.0), ASHFOX_FRESNEL_F0, ASHFOX_FRESNEL_MAX);
  vec3 R = reflect(-V, N);
  R.y = max(R.y, 0.0);
  vec3 ssrRgb = vec3(0.0);
  float ssrConf = 0.0;
  float ssrGain = clamp(uSsrWeight, 0.0, 1.0);
  if (uHasExternalSsr > 0.5 && ssrGain > 0.001) {
    if (uHasSceneDepth > 0.5) {
      // Current-frame depth trace: validity comes strictly from screen hit confidence.
      vec4 traced = traceWaterReflection(vWorldPos, R, screenUv);
      ssrRgb = traced.rgb;
      ssrConf = traced.a * ssrGain;
    } else {
      // External temporal SSR buffer: strictly gated by temporal validity (0 on cut/first frame).
      vec4 ssrSample = texture2D(uSsrColorMap, screenUv);
      ssrRgb = ssrSample.rgb;
      ssrConf = smoothstep(0.015, 0.22, ssrSample.a) * clamp(uReflTemporalValid, 0.0, 1.0) * ssrGain;
    }
  }
  vec3 envMiss = vec3(0.0);
  if (ssrConf < 0.999) {
    envMiss = ashfoxWaterReflectionMiss(vWorldPos, R, sampleEnvReflection(R));
  }
  vec3 refl = mix(envMiss, ssrRgb, ssrConf);
  float reflWeight = clamp(fresnel * reflAccess, 0.0, 0.98);

  vec3 wState = evalWaterWeatherState();
  float clearSkyGate = waterCloudTrans * (1.0 - rainOvercast * 0.85) * (1.0 - wState.y * 0.92);
  float causticDistFade = ashfoxWaterCausticDistanceFade(dist);
  float causticGain = max(uCausticsStrength, 0.0) / ASHFOX_DEFAULT_CAUSTICS_STRENGTH;
  if (uHasSceneDepth > 0.5 && uDaylight > 0.002 && vertDepthM > 0.0 && L.y > 0.0 && causticDistFade > 0.0 && clearSkyGate > 0.002 && fallMask < 0.999 && reflWeight < 0.92) {
    vec3 causticRgb = transmit * sunIrrad;
    float causticVis = max(causticRgb.r, max(causticRgb.g, causticRgb.b)) * (1.0 - reflWeight) * clearSkyGate * (1.0 - fallMask) * causticGain * clamp(L.y, 0.0, 1.0) * causticDistFade;
    if (causticVis > 0.002) {
      float causticOct = dist > 8.0 ? min(uWaterCausticOctaves, 1.0) : uWaterCausticOctaves;
      vec3 rawCaustics = ashfoxWaterSunCaustics(bedWorldPos, vWorldPos.y, L, t, causticGain, extinction, causticOct);
      float causticWeight = clearSkyGate * (1.0 - fallMask) * causticDistFade * smoothstep(0.002, 0.012, causticVis);
      vec3 causticAdd = min(
        waterBedCausticLight(rawCaustics, sunIrrad, extinction, viewPathM) * refrBedCol,
        sunIrrad * transmit * 0.65
      );
      body += causticAdd * causticWeight;
    }
  }

  float sssWeight = clamp(vWaveCrest * 0.75 + crestMask * 0.95 + fallMask * 0.45, 0.0, 1.2);
  body += ashfoxWaterSss(V, L, sunIrrad, uWaterSssTint, sssWeight * (0.35 + 0.65 * clarity));

  float surfaceAlpha;
  vec3 col;
  if (uHasSceneDepth > 0.5) {
    surfaceAlpha = ashfoxWaterSurfaceAlpha(transmit, reflWeight, ASHFOX_WATER_MIN_ALPHA);
    col = ashfoxWaterComposite(body, refl, transmit, reflWeight, surfaceAlpha, 1.0);
  } else {
    float bodyOpacity = 1.0 - min(transmit.r, min(transmit.g, transmit.b));
    float f = clamp(reflWeight, 0.0, 1.0);
    surfaceAlpha = clamp(bodyOpacity + f * (1.0 - bodyOpacity), ASHFOX_WATER_MIN_ALPHA, 0.98);
    col = (refl * f + body * (1.0 - f)) / max(surfaceAlpha, 0.001);
  }

  float effRough = clamp(sqrt(ASHFOX_WATER_ROUGHNESS * ASHFOX_WATER_ROUGHNESS + waveVar), ASHFOX_WATER_ROUGHNESS, 0.42);
  float spec = ashfoxGgxToksvigSpec(N, V, L, effRough, dist, vec2(ASHFOX_TOKSVIG_DIST_M, ASHFOX_TOKSVIG_ROUGHNESS_GAIN));
  // Single Fresnel-weighted microfacet solar glint gated to exact zero when occluded or overcast.
  float sunGlintGate = clamp(clearSkyGate * (1.0 - wState.y), 0.0, 1.0);
  col += directSunIrrad * sunGlintGate * (spec * fresnel);

  float foamBandM = max(uFoamBandWidthM > 0.001 ? uFoamBandWidthM : ASHFOX_CONTACT_FOAM_DEPTH_M, 0.02);
  vec2 flowUv = mix(
    worldXZ - vFlow * (t * 0.55),
    vec2(vUv.x * ASHFOX_WATER_UV_METRES * 1.35, fallUvY / (0.85 + 0.25 * gravStretch) - t * 2.15),
    fallMask
  );
  float foamCrest = clamp(max(crestMask, max(fallMask * 0.75, impactMask)), 0.0, 1.0);
  float foam = ashfoxWaterFoam(vertDepthM, flowUv, t, foamCrest, uFoamStyle, uFoamStrength, foamBandM, uFoamPersistenceS) * (0.35 + 0.65 * distNormFade);
  float foamMix = clamp(foam * 0.68, 0.0, 0.68);
  vec3 foamCol = vec3(ASHFOX_FOAM_RGB) * ashfoxWaterIrradiance(ambientIrrad, directSunIrrad, max(dot(surfN, L), L.y * fallMask));
  col = mix(col, foamCol, foamMix);
  float cascadeSheetAlpha = clamp(mix(ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX, foam), ASHFOX_CASCADE_CORE_ALPHA_MIN, ASHFOX_CASCADE_CORE_ALPHA_MAX);
  float alpha = ashfoxWaterCompositeAlpha(mix(max(surfaceAlpha, foam * 0.52), cascadeSheetAlpha, fallMask), uHasSceneDepth);

  vec4 vAshfoxAerial = worldFog(vWorldPos, vSkyAccess);
  col = mix(col, vAshfoxAerial.rgb, vAshfoxAerial.a);
  if (uIsUnderwater > 0.0) {
    float cosThetaI = max(0.0, dot(-V, N));
    float winMask = smoothstep(ASHFOX_SNELL_CRIT_MIN, ASHFOX_SNELL_CRIT_MAX, cosThetaI);
    vec3 refrAirDir = dot(-V, -N) < -ASHFOX_SNELL_CRIT_COS ? normalize(refract(-V, -N, 1.333)) : normalize(vec3(-V.x, 0.05, -V.z));
    vec3 winSky = ashfoxWaterSkyFallback(refrAirDir, L, uHorizonColor, uSkyColor, uSunColor);
    vec3 tirCol = vec3(ASHFOX_UW_TINT_RGB) * 0.62 + body * 0.45;
    float godRayGain = uGodRayStrength / ASHFOX_DEFAULT_GOD_RAY_STRENGTH;
    float uwRays = uDaylight > 0.002 ? waterUnderwaterRays(worldXZ, t, L.y, clearSkyGate * (1.0 - fallMask), godRayGain) : 0.0;
    vec3 uwSurfCol = mix(tirCol, winSky, winMask) + vec3(ASHFOX_UW_TINT_RGB) * sunIrrad * uwRays * (0.35 + 0.65 * winMask);
    vec3 uwAtten = exp(-dist * vec3(ASHFOX_UW_EXT_RGB) * mix(1.4, 0.6, clamp(uUnderwaterClarity, 0.05, 0.99)));
    vec3 uwFinal = mix(vec3(ASHFOX_UW_TINT_RGB), uwSurfCol, uwAtten);
    col = mix(col, uwFinal, uIsUnderwater);
    alpha = mix(alpha, mix(0.94, 0.52, winMask), uIsUnderwater);
  }

  col = max(col, vec3(0.0));
  if (uHasSceneDepth > 0.5) {
    if (uIsUnderwater > 0.0 && alpha < 0.999) {
      col = ashfoxWaterSceneComposite(col, texture2D(uSceneColorMap, screenUv).rgb, alpha);
    }
    // Refracted bed + Beer-Lambert + single reflection + sun spec are already composited;
    // write opaque alpha=1.0 so NormalBlending preserves water and downstream post keeps valid alpha.
    alpha = 1.0;
  }
  gl_FragColor = vec4(col, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
