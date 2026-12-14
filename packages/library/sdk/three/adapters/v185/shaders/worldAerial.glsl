// @section noise
#ifndef ASHFOX_SHARED_NOISE
#define ASHFOX_SHARED_NOISE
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
#endif

// @section surface_pars
// @ashfox:generated-start surface
// Generated from packages/library/sdk/shader-core/surface.core.glsl (glsl); do not edit.
// Pure world surface kernels. Tuning arguments are projected from the spec by the emitter.
uint ashfoxBlockHash(ivec3 cell) {
  uint h = uint(ashfoxHash21(vec2(float(cell.x), float(cell.z))) * 65536.0);
  h = h ^ (uint(cell.x) * 73856093u);
  h = h ^ (uint(cell.y) * 19349663u);
  h = h ^ (uint(cell.z) * 83492791u);
  h = (h ^ (h >> 16u)) * 2146121005u;
  h = (h ^ (h >> 15u)) * 2221713035u;
  return h ^ (h >> 16u);
}

// Mask bits: 1 = quarter turns, 2 = mirror, 4 = offset. Pivot is zero for derivatives.
vec2 ashfoxUvLinear(vec2 uv, uint hash, uint mask, float pivot) {
  uint turn = hash & 3u;
  vec2 result = uv;
  if ((mask & 1u) != 0u) {
    if (turn == 1u) { result = vec2(pivot - uv.y, uv.x); }
    if (turn == 2u) { result = vec2(pivot - uv.x, pivot - uv.y); }
    if (turn == 3u) { result = vec2(uv.y, pivot - uv.x); }
  }
  if ((mask & 2u) != 0u && (hash & 4u) != 0u) {
    result.x = pivot - result.x;
  }
  return result;
}

vec2 ashfoxStochasticUv(vec2 uv, uint hash, uint mask) {
  vec2 result = ashfoxUvLinear(uv, hash, mask, 1.0);
  if ((mask & 4u) != 0u) {
    result += vec2(float((hash >> 8u) & 255u), float((hash >> 16u) & 255u)) / 256.0;
  }
  return result;
}

// Return the transformed UV and the two transformed, unwrapped texture gradients.
vec2 ashfoxStochasticUvGrad(vec2 uv, vec2 dx, vec2 dy, uint hash, uint mask, out vec2 gradX, out vec2 gradY) {
  gradX = ashfoxUvLinear(dx, hash, mask, 0.0);
  gradY = ashfoxUvLinear(dy, hash, mask, 0.0);
  return ashfoxStochasticUv(uv, hash, mask);
}

float ashfoxSurfaceMacroSignal(vec3 worldPos, vec2 macroScales) {
  float nearNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
  float farNoise = ashfoxValueNoise(worldPos.xz / max(macroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
  return clamp(0.65 * nearNoise + 0.35 * farNoise, -1.0, 1.0);
}

// Components: relative albedo value, hue shift, relative roughness.
vec3 ashfoxMacroVariation(vec3 worldPos) {
  float signal = ashfoxSurfaceMacroSignal(worldPos, vec2(24.0, 96.0));
  return signal * vec3(0.07, 0.03, -0.06);
}

float ashfoxEdgeBand(float distanceM, float widthM) {
  return 1.0 - smoothstep(0.0, widthM, max(0.0, distanceM));
}

// Edges ordered -U, +U, -V, +V; kinds 0=none, 1=exposed, 2=contact, 3=ground.
// Only exposed edges bevel. Return tangent-plane tilt XY and highlight weight Z.
vec3 ashfoxEdgeBevel(vec4 edgeDist, uvec4 edgeKind) {
  float widthM = 0.035;
  vec4 band = vec4(
    edgeKind.x == 1u ? ashfoxEdgeBand(edgeDist.x, widthM) : 0.0,
    edgeKind.y == 1u ? ashfoxEdgeBand(edgeDist.y, widthM) : 0.0,
    edgeKind.z == 1u ? ashfoxEdgeBand(edgeDist.z, widthM) : 0.0,
    edgeKind.w == 1u ? ashfoxEdgeBand(edgeDist.w, widthM) : 0.0);
  vec2 tilt = vec2(band.y - band.x, band.w - band.z);
  return vec3(tilt, max(max(band.x, band.y), max(band.z, band.w)) * 0.2);
}

float ashfoxContactBand(float distanceM, uint kind) {
  return kind >= 2u ? ashfoxEdgeBand(distanceM, 0.08) : 0.0;
}

float ashfoxWeatherGradient(float heightM, float extentM, float falloff) {
  return exp(-max(0.0, heightM) * falloff / extentM);
}

// Weights in moss, grime, damp, dust order. Contact and ground height are independent.
vec4 ashfoxWeatherMask(vec4 edgeDist, uvec4 edgeKind, float heightAboveGround, float skyExposure) {
  float contact = max(max(ashfoxContactBand(edgeDist.x, edgeKind.x), ashfoxContactBand(edgeDist.y, edgeKind.y)),
    max(ashfoxContactBand(edgeDist.z, edgeKind.z), ashfoxContactBand(edgeDist.w, edgeKind.w)));
  float sky = clamp(skyExposure, 0.0, 1.0);
  float moss = ashfoxWeatherGradient(heightAboveGround, 0.8, 2.0);
  float grime = ashfoxWeatherGradient(heightAboveGround, 1.2, 1.5);
  float damp = ashfoxWeatherGradient(heightAboveGround, 0.6, 2.0);
  float dust = ashfoxWeatherGradient(heightAboveGround, 2.0, 1.0);
  return vec4(max(contact, moss) * (1.0 - sky), max(contact, grime), max(contact, damp) * (1.0 - sky), dust * sky);
}

// Tangent-plane detail in xy, micro-roughness in z. Both come from the same value-noise cell.
vec3 ashfoxDetailSurface(vec3 worldPos, float classAmp, float detailScale) {
  vec2 p = (worldPos.xz + worldPos.y * vec2(0.37, 0.61)) / detailScale;
  vec2 cell = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  // Convert the cubic derivative to a slope over one fifth of a noise cell.
  vec2 slope = 1.2 * f * (1.0 - f);
  float a = ashfoxHash21(cell);
  float b = ashfoxHash21(cell + vec2(1.0, 0.0));
  float c = ashfoxHash21(cell + vec2(0.0, 1.0));
  float d = ashfoxHash21(cell + vec2(1.0, 1.0));
  vec2 gradient = slope * vec2(mix(b - a, d - c, u.y), mix(c - a, d - b, u.x));
  float value = mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
  return vec3(gradient * clamp(classAmp, 0.0, 0.12), (value * 2.0 - 1.0) * classAmp);
}
// @ashfox:generated-end surface
// @ashfox:generated-start terrainPom
// Generated from packages/library/sdk/shader-core/terrainPom.core.glsl (glsl); do not edit.
// Vertex-hoisted terrain macro signal; the surface kernel owns the noise and mixing.
float ashfoxMacroValue(vec3 worldPos, vec2 macroScales) {
  return ashfoxSurfaceMacroSignal(worldPos, macroScales);
}

float ashfoxPomShadowStep(float sampleHeight, float rayHeight, float t) {
  return (sampleHeight - rayHeight) * 2.0 / t;
}

float ashfoxPomTransmissionFloor() {
  return 0.4;
}

float ashfoxPomTransmission(float obstruction, float fade, float nDotL) {
  if (nDotL <= 0.0) return 1.0;
  return mix(1.0, clamp(1.0 - obstruction, ashfoxPomTransmissionFloor(), 1.0), fade);
}

float ashfoxPomDepth(float depthM, float nDotV) {
  return depthM * smoothstep(0.10, 0.35, nDotV);
}

// Preserve the complete outer texel, then ease into relief across the next.
float ashfoxPomEdgeFade(vec3 cell, vec3 faceNormal, float tileSize) {
  vec3 localPos = fract(cell);
  vec3 edge = min(localPos, 1.0 - localPos);
  edge = mix(edge, vec3(0.5, 0.5, 0.5), step(vec3(0.9999, 0.9999, 0.9999), abs(faceNormal)));
  return smoothstep(1.0, 2.0, min(edge.x, min(edge.y, edge.z)) * tileSize);
}

vec2 ashfoxPomClamp(vec2 origin, vec2 offsetUv, float depth, vec4 bounds) {
  vec2 limitUv = vec2(depth, depth);
  return clamp(origin + offsetUv, max(origin - limitUv, bounds.xy), min(origin + limitUv, bounds.zw));
}

float ashfoxPomAo(float ao) {
  return mix(1.0, ao, 0.55);
}
// @ashfox:generated-end terrainPom

// @section vert_pars
#if defined(ASHFOX_HAS_SKY_ACCESS) || defined(ASHFOX_HAS_SKY_EXPOSURE)
attribute vec4 _sky_edge;
#endif
#ifdef ASHFOX_SCATTER_SKY_EXPOSURE
#ifndef USE_UV1
attribute vec2 uv1;
#endif
#endif
#ifdef ASHFOX_HAS_INST_WET_EXPOSURE
attribute float aAshfoxWetExposure;
#endif
#ifdef ASHFOX_DYNAMIC_WET_EXPOSURE
uniform float uAshfoxEntitySkyExposure;
#endif
uniform vec3 uAerialZenith;
uniform vec3 uAerialHorizon;
uniform vec3 uAerialSunDir;
uniform vec3 uAerialSunColor;
uniform float uAerialFogDensity;
uniform float uAerialHeightFalloff;
uniform float uAerialMieHalo;
uniform float uAerialAlpenglow;
uniform float uAerialRefY;
uniform float uAerialMistAltitude;
uniform float uAerialMistDensity;
uniform float uCameraSubterraneanFactor;
varying float vAshfoxSkyAccess;
varying float vAshfoxSkyExposure;
varying vec3 vAshfoxWetPos;
varying vec3 vAshfoxWetNorm;
varying vec4 vAshfoxAerial;

// @ashfox:generated-start sky
// Generated from packages/library/sdk/shader-core/sky.core.glsl (glsl); do not edit.
// Physical single-scattering Rayleigh/Mie + ozone sky and tiered 1..3 layer procedural clouds; requires noise.
float ashfoxRayleighPhase(float cosTheta) {
  return 0.0596831 * (1.0 + cosTheta * cosTheta);
}

float ashfoxHgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

// Analytic distance from radius r along direction cosine mu to concentric sphere of radius targetR.
float ashfoxAtmoRayDist(float r, float mu, float targetR) {
  float disc = r * r * (mu * mu - 1.0) + targetR * targetR;
  return max(-r * mu + sqrt(max(disc, 0.0)), 0.0);
}

// Analytic 3-sample quadratic-spaced optical depth along the sun ray (R, M, ozone) — no LUT texture.
vec3 ashfoxSunOpticalDepth(float r, float muSun) {
  float tSun = ashfoxAtmoRayDist(r, muSun, 6420.0);
  vec3 od = vec3(0.0);
  for (int j = 0; j < 3; j++) {
    float u = (float(j) + 0.5) / 3.0;
    float t = tSun * u * u;
    float ds = tSun * (2.0 * u / 3.0);
    float rSample = sqrt(max(r * r + 2.0 * r * t * muSun + t * t, 6360.0 * 6360.0));
    float alt = max(rSample - 6360.0, 0.0);
    float dR = exp(-alt / 8.0);
    float dM = exp(-alt / 1.2);
    float dO = max(0.0, 1.0 - abs(alt - 25.0) / 15.0);
    od += vec3(dR, dM, dO) * ds;
  }
  return od;
}

// Physical single-scattering Rayleigh + Mie + ozone sky (8 view x 3 light samples, <= 16 x 4).
// Always finite for sun elevations from -10 deg to 90 deg and monotonic in sun elevation.
vec3 ashfoxEvalPhysicalSky(
  vec3 dir,
  vec3 sunDir,
  vec3 sunColor,
  vec3 zenithTint,
  vec3 horizonTint,
  float mieHalo,
  float alpenglow
) {
  float mu = clamp(dir.y, 0.001, 1.0);
  vec3 nightBase = mix(vec3(0.052, 0.068, 0.110), vec3(0.024, 0.036, 0.068), 1.0 - exp(-mu * 3.5));
  vec3 nightGrad = mix(horizonTint, zenithTint, 1.0 - exp(-mu * 4.0));
  vec3 nightFloor = nightBase + nightGrad * 0.18;
  float sunLift = smoothstep(-0.18, 0.06, sunDir.y);
  if (sunLift <= 0.0) {
    return max(nightFloor, vec3(0.0));
  }
  float r0 = 6360.2;
  float tMax = ashfoxAtmoRayDist(r0, mu, 6420.0);
  float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  float phaseR = ashfoxRayleighPhase(cosTheta);
  float phaseM = ashfoxHgPhase(cosTheta, 0.76);

  vec3 betaR = vec3(0.005802, 0.013558, 0.0331);
  float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  float betaMScat = 0.003996 * mieScale;
  float betaMExt = 0.00440 * mieScale;
  vec3 betaO = vec3(0.000650, 0.001881, 0.000085);

  vec3 sumR = vec3(0.0);
  vec3 sumM = vec3(0.0);
  vec3 odView = vec3(0.0);

  for (int i = 0; i < 8; i++) {
    float s0 = float(i) / 8.0;
    float s1 = float(i + 1) / 8.0;
    float t0 = tMax * s0 * s0;
    float t1 = tMax * s1 * s1;
    float tMid = 0.5 * (t0 + t1);
    float ds = t1 - t0;

    float r = sqrt(max(r0 * r0 + 2.0 * r0 * tMid * mu + tMid * tMid, 6360.0 * 6360.0));
    float alt = max(r - 6360.0, 0.0);
    float dR = exp(-alt / 8.0) * ds;
    float dM = exp(-alt / 1.2) * ds;
    float dO = max(0.0, 1.0 - abs(alt - 25.0) / 15.0) * ds;
    odView += vec3(dR, dM, dO);

    float muSun = clamp(sunDir.y, -1.0, 1.0);
    float muHoriz = -sqrt(max(1.0 - (6360.0 / r) * (6360.0 / r), 0.0));
    float sunVis = smoothstep(muHoriz - 0.06, muHoriz + 0.03, muSun);
    vec3 odSun = ashfoxSunOpticalDepth(r, max(muSun, -0.25));
    vec3 odTotal = odView + odSun;
    vec3 tau = betaR * odTotal.x + vec3(betaMExt * odTotal.y) + betaO * odTotal.z;
    vec3 trans = exp(-min(tau, vec3(40.0))) * sunVis;
    sumR += trans * dR;
    sumM += trans * dM;
  }

  vec3 scatter = (sumR * betaR * phaseR + sumM * (betaMScat * phaseM)) * 18.0 * sunColor * sunLift;
  float lowHorizon = exp(-mu * 5.5) * smoothstep(-0.08, 0.04, sunDir.y) * clamp(alpenglow, 0.0, 1.5);
  scatter += sunColor * vec3(0.24, 0.11, 0.03) * lowHorizon * (0.4 + 0.6 * max(cosTheta, 0.0));

  return max(scatter + nightFloor, vec3(0.0));
}

// Fast 3-octave value noise for procedural tiered cloud layers.
float ashfoxCloudFbm3(vec2 p) {
  float s = 0.55 * ashfoxValueNoise(p);
  vec2 q = p * 2.04 + vec2(13.7, 7.3);
  s += 0.30 * ashfoxValueNoise(q);
  q = q * 2.03 + vec2(5.1, 19.4);
  s += 0.15 * ashfoxValueNoise(q);
  return s;
}

// Evaluates 1..3 procedural cloud layers at distinct altitudes and drift speeds.
vec4 ashfoxEvalCloudLayers(
  int layerCount,
  vec3 dir,
  vec3 sunDir,
  vec3 sunColor,
  vec3 skyHorizon,
  vec3 skyZenith,
  float coverage,
  float altitude,
  float time
) {
  if (dir.y <= 0.01 || coverage <= 0.001 || layerCount <= 0) {
    return vec4(0.0, 0.0, 0.0, 0.0);
  }
  float altScale = clamp(altitude, 60.0, 1200.0) / 220.0;
  float skyLum = clamp(dot(skyHorizon, vec3(0.2126, 0.7152, 0.0722)) * 2.5, 0.0, 1.0);
  float cloudDay = smoothstep(0.04, 0.42, skyLum);
  float sdRaw = clamp(dot(dir, sunDir), -1.0, 1.0);
  float sd = max(sdRaw, 0.0);
  float forward = pow(sd, 4.0) * 0.32 + ashfoxHgPhase(sdRaw, 0.62) * 0.10;
  vec3 dayTop = mix(vec3(1.0, 0.99, 0.97), sunColor * 1.06, 0.26) * (1.0 + forward);
  vec3 cloudTop = mix(mix(skyHorizon * 1.35, skyZenith * 1.65, 0.45), dayTop, cloudDay);
  vec3 dayShade = mix(vec3(0.42, 0.52, 0.68), skyZenith, 0.46) * 0.82;
  vec3 cloudShade = mix(skyZenith * 0.92, dayShade, cloudDay);

  vec3 accCol = vec3(0.0);
  float accAlpha = 0.0;

  if (layerCount >= 3) {
    vec2 uv2 = (dir.xz / (dir.y + 0.10)) * vec2(1.45, 0.55) / (altScale * 2.8) + vec2(time * 0.024, time * 0.007) + vec2(-5.3, 4.1);
    float n2 = ashfoxCloudFbm3(uv2);
    float thr2 = 0.72 - coverage * 0.30;
    float a2 = smoothstep(thr2, thr2 + 0.18, n2) * 0.38;
    vec3 c2 = mix(cloudTop * 1.02, skyHorizon * 1.05, 0.25);
    accCol = c2 * a2;
    accAlpha = a2;
  }

  if (layerCount >= 2) {
    vec2 uv1 = (dir.xz / (dir.y + 0.13)) * (0.72 / (altScale * 1.65)) + vec2(time * 0.015, time * 0.0055) + vec2(3.7, -2.1);
    float n1 = ashfoxCloudFbm3(uv1);
    float thr1 = 0.69 - coverage * 0.36;
    float a1 = smoothstep(thr1, thr1 + 0.16, n1) * 0.62;
    vec3 c1 = mix(cloudTop * 0.98, cloudShade * 1.06, smoothstep(0.42, 0.78, n1));
    accCol = mix(accCol, c1, a1);
    accAlpha = a1 + accAlpha * (1.0 - a1);
  }

  vec2 uv0 = (dir.xz / (dir.y + 0.16)) * (0.42 / altScale) + vec2(time * 0.009, time * 0.0035);
  float n0 = ashfoxCloudFbm3(uv0);
  float n0Sun = ashfoxCloudFbm3(uv0 + sunDir.xz * 0.06);
  float thr0 = 0.66 - coverage * 0.42;
  float a0 = smoothstep(thr0, thr0 + 0.14, n0);
  float selfShadow = smoothstep(-0.12, 0.14, n0Sun - n0);
  float underShade = smoothstep(0.38, 0.78, n0);
  vec3 c0 = mix(cloudTop, cloudShade, clamp(selfShadow * 0.62 + underShade * 0.38, 0.0, 0.84));
  accCol = mix(accCol, c0, a0);
  accAlpha = a0 + accAlpha * (1.0 - a0);

  float fade = smoothstep(0.015, 0.12, dir.y) * 0.95;
  // Premultiplied RGBA: also safe to interpolate across sky mesh vertices.
  return vec4(accCol * fade, accAlpha * fade);
}

// Physical solar disc blended smoothly above the horizon.
vec3 ashfoxEvalSunDisc(vec3 dir, vec3 sunDir, vec3 sunColor) {
  float sd = max(dot(dir, sunDir), 0.0);
  float disc = smoothstep(0.99955, 0.99978, sd) * smoothstep(-0.02, 0.04, sunDir.y);
  return sunColor * disc * 5.5;
}
// @ashfox:generated-end sky
// @ashfox:generated-start aerial
// Generated from packages/library/sdk/shader-core/aerial.core.glsl (glsl); do not edit.
// Aerial perspective & exponential height fog. Sky access is cave-only: it darkens aerial haze, never gates rain.
float ashfoxAerialMiePhase(float sunDot) {
  float m2 = sunDot * sunDot;
  float m4 = m2 * m2;
  float m8 = m4 * m4;
  return m4 * 0.42 + m8 * m8 * m8 * 0.38;
}

float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
  return clamp(max(1.0 - skyAccess, cameraSubterranean * 0.85), 0.0, 1.0);
}

vec3 ashfoxAerialSubShadow(vec3 scatter, float subMix) {
  return mix(scatter, vec3(0.0024, 0.0034, 0.0056), subMix);
}

// Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
float ashfoxHeightFogOpticalDepth(
  float dist,
  float camY,
  float worldY,
  float refY,
  float density,
  float heightFalloff
) {
  float d = max(dist, 0.0);
  float rho = max(density, 0.0);
  if (d <= 0.0 || rho <= 0.0) {
    return 0.0;
  }
  // Density is capped at rho below refY. Sort endpoints so the integral
  // is orientation independent, then integrate the two actual segment lengths.
  float lo = min(camY, worldY) - refY;
  float hi = max(camY, worldY) - refY;
  if (hi <= 0.0) {
    return rho * d;
  }
  float k = max(heightFalloff, 0.0);
  float below = lo < 0.0 ? -lo / (hi - lo) : 0.0;
  float h0 = max(lo, 0.0);
  float x = k * (hi - h0);
  float hTerm = x > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
  return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
}

// Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
vec4 ashfoxEvalAerialFog(
  float dist,
  float camY,
  float worldY,
  float refY,
  float density,
  float heightFalloff,
  float mistAltitude,
  float mistDensity,
  vec3 skyScatter,
  float skyAccess,
  float cameraSubterranean
) {
  float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
  od += ashfoxHeightFogOpticalDepth(
    dist, camY, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04)
  );
  float fogAlpha = clamp(1.0 - exp(-od), 0.0, 1.0);
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  vec3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
  return vec4(inscatter, min(fogAlpha, 0.96));
}

// Terrain-array mid/far scatter palette (Godot 4, Unity 6) with the sun Mie lobe.
vec3 ashfoxAerialTerrainScatter(vec3 zenith, vec3 horizon, vec3 fogColor, vec3 sunColor, float sunDot, float farMix) {
  vec3 midSteel = mix(zenith * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon, 0.28), 0.54);
  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), horizon, 0.65), fogColor, 0.42);
  return mix(midSteel, farHaze, farMix) + sunColor * ashfoxAerialMiePhase(sunDot) * 0.28 * farMix;
}
// @ashfox:generated-end aerial

// @section vert_body
#include <worldpos_vertex>
#ifdef ASHFOX_HAS_SKY_ACCESS
vAshfoxSkyAccess = clamp(_sky_edge.x, 0.03, 1.0);
#else
vAshfoxSkyAccess = 1.0;
#endif
#ifdef ASHFOX_HAS_SKY_EXPOSURE
vAshfoxSkyExposure = clamp(_sky_edge.y, 0.0, 1.0);
#elif defined(ASHFOX_SCATTER_SKY_EXPOSURE)
vAshfoxSkyExposure = clamp(uv1.x, 0.0, 1.0);
#elif defined(ASHFOX_HAS_INST_WET_EXPOSURE)
vAshfoxSkyExposure = clamp(aAshfoxWetExposure, 0.0, 1.0);
#elif defined(ASHFOX_DYNAMIC_WET_EXPOSURE)
vAshfoxSkyExposure = clamp(uAshfoxEntitySkyExposure, 0.0, 1.0);
#else
vAshfoxSkyExposure = 1.0;
#endif
vec4 aerialWp = vec4(transformed, 1.0);
vec3 ashfoxWetObjN = objectNormal;
#ifdef USE_BATCHING
aerialWp = batchingMatrix * aerialWp;
#endif
#ifdef USE_INSTANCING
aerialWp = instanceMatrix * aerialWp;
ashfoxWetObjN = mat3(instanceMatrix) * ashfoxWetObjN;
#endif
aerialWp = modelMatrix * aerialWp;
vAshfoxWetPos = aerialWp.xyz;
vAshfoxWetNorm = normalize(mat3(modelMatrix) * ashfoxWetObjN);
#ifdef USE_FOG
vec3 aerialVec = aerialWp.xyz - cameraPosition;
float aerialDist = length(aerialVec);
vec3 aerialDir = aerialVec / max(aerialDist, 0.0001);
// Evaluate the same cloud-free physical sky radiance as the sky dome, once per vertex.
vec3 skyScatter = ashfoxEvalPhysicalSky(
  aerialDir, uAerialSunDir, uAerialSunColor, uAerialZenith, uAerialHorizon,
  uAerialMieHalo, uAerialAlpenglow
);
vAshfoxAerial = ashfoxEvalAerialFog(
  aerialDist,
  cameraPosition.y,
  aerialWp.y,
  uAerialRefY,
  uAerialFogDensity,
  uAerialHeightFalloff,
  uAerialMistAltitude,
  uAerialMistDensity,
  skyScatter,
  vAshfoxSkyAccess,
  uCameraSubterraneanFactor
);
#else
vAshfoxAerial = vec4(0.0);
#endif

// @section frag_pars
uniform bool uAshfoxReceiverPass;
varying float vAshfoxSkyAccess;
varying float vAshfoxSkyExposure;
varying vec3 vAshfoxWetPos;
varying vec3 vAshfoxWetNorm;
varying vec4 vAshfoxAerial;
uniform float uAshfoxRainIntensity;
uniform float uAshfoxSurfaceWetness;
uniform float uAshfoxSnowIntensity;
uniform float uAshfoxPuddleCoverage;
uniform float uAshfoxRippleTime;
uniform sampler2D uAshfoxShoreMap;
uniform vec4 uAshfoxShoreBounds;
uniform vec4 uAshfoxShoreRange;
uniform vec4 uAshfoxWetTuning;
uniform vec4 uAshfoxWetRipple;

#ifndef ASHFOX_SHARED_NOISE
#define ASHFOX_SHARED_NOISE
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
#endif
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

// @section wetness_body
#ifdef ASHFOX_TERRAIN_FLAGS
if ((ashfoxSurfaceFlags & 16u) == 0u && uAshfoxSnowIntensity > 0.0) {
  float snowCover = ashfoxWetSkyMask(vAshfoxSkyExposure, uAshfoxSnowIntensity, uAshfoxWetRipple.w)
    * max(normalize(vAshfoxWetNorm).y, 0.0);
  material.diffuseColor = mix(material.diffuseColor, vec3(0.9), snowCover);
  material.diffuseContribution = material.diffuseColor * (1.0 - material.metalness);
  material.roughness = mix(material.roughness, 0.9, snowCover);
}
if ((ashfoxSurfaceFlags & 8u) == 0u)
#endif
if (uAshfoxSurfaceWetness > 0.0 || uAshfoxShoreRange.z > 0.5) {
  vec3 ashfoxWetN = normalize(vAshfoxWetNorm);
  float ashfoxUpFacing = clamp(ashfoxWetN.y, -1.0, 1.0);
  float ashfoxSkyExp = clamp(vAshfoxSkyExposure, 0.0, 1.0);
  float ashfoxRainWet = ashfoxWetSkyMask(ashfoxSkyExp, uAshfoxSurfaceWetness, uAshfoxWetRipple.w);
  float ashfoxShoreWet = 0.0;
  if (uAshfoxShoreRange.z > 0.5) {
    vec2 ashfoxShoreUv = (vAshfoxWetPos.xz - uAshfoxShoreBounds.xy) * uAshfoxShoreBounds.zw;
    if (ashfoxShoreUv.x >= 0.0 && ashfoxShoreUv.x <= 1.0 && ashfoxShoreUv.y >= 0.0 && ashfoxShoreUv.y <= 1.0) {
      vec4 ashfoxShoreTex = texture2D(uAshfoxShoreMap, ashfoxShoreUv);
      float ashfoxLocalWaterY = uAshfoxShoreRange.x + ((ashfoxShoreTex.r * 65280.0 + ashfoxShoreTex.g * 255.0) / 65535.0) * uAshfoxShoreRange.y;
      ashfoxShoreWet = ashfoxWetShoreMask(vAshfoxWetPos.y, ashfoxLocalWaterY, ashfoxShoreTex.b, ashfoxUpFacing, ashfoxSkyExp, uAshfoxWetRipple.w);
    }
  }
  float ashfoxWetMask = max(ashfoxRainWet, ashfoxShoreWet);
  float ashfoxCavity = 0.65 * ashfoxValueNoise(vAshfoxWetPos.xz * 0.22) + 0.35 * ashfoxValueNoise(vAshfoxWetPos.xz * 0.78);
  float ashfoxPuddleMask = ashfoxWetPuddleMask(ashfoxRainWet, uAshfoxPuddleCoverage, ashfoxCavity, ashfoxUpFacing);
  if (ashfoxWetMask > 0.0 || ashfoxPuddleMask > 0.0) {
    vec3 ashfoxWetAlbedo = material.diffuseColor;
    float ashfoxWetRough = material.roughness;
    float ashfoxPorosity = (1.0 - material.metalness) * clamp(material.roughness, 0.15, 1.0);
    ashfoxApplyWetnessPbr(
      ashfoxWetAlbedo,
      ashfoxWetRough,
      ashfoxWetN,
      ashfoxWetMask,
      ashfoxPuddleMask,
      ashfoxPorosity,
      uAshfoxWetTuning
    );
    if (ashfoxPuddleMask > 0.001 && uAshfoxRainIntensity > 0.001) {
      vec3 ashfoxRipN = ashfoxWetRippleNormal(vAshfoxWetPos.xz * 0.65, uAshfoxRippleTime, uAshfoxRainIntensity, uAshfoxWetRipple.xy);
      ashfoxWetN = normalize(mix(ashfoxWetN, ashfoxRipN, clamp(ashfoxPuddleMask * 0.55, 0.0, 0.55)));
    }
    vec3 ashfoxWetViewDir = normalize(cameraPosition - vAshfoxWetPos);
    float ashfoxF1 = 1.0 - clamp(dot(ashfoxWetN, ashfoxWetViewDir), 0.0, 1.0);
    float ashfoxF2 = ashfoxF1 * ashfoxF1;
    float ashfoxSheen = ashfoxWetVerticalSheen(ashfoxRainWet, ashfoxUpFacing, ashfoxF2 * ashfoxF2, uAshfoxWetRipple.z);
    material.diffuseColor = ashfoxWetAlbedo;
    material.diffuseContribution = ashfoxWetAlbedo * (1.0 - material.metalness);
    material.roughness = clamp(ashfoxWetRough - ashfoxSheen * 0.25, uAshfoxWetTuning.z, 1.0);
    float ashfoxSpecBoost = clamp(max(ashfoxPuddleMask, ashfoxSheen), 0.0, 1.0);
    material.specularColor = mix(material.specularColor, vec3(0.06), ashfoxSpecBoost);
    material.specularColorBlended = mix(material.specularColor, material.diffuseColor, material.metalness);
    if (ashfoxPuddleMask > 0.001) {
      vec3 ashfoxWetViewN = normalize((viewMatrix * vec4(ashfoxWetN, 0.0)).xyz);
      normal = normalize(mix(normal, ashfoxWetViewN, clamp(ashfoxPuddleMask * uAshfoxWetTuning.w, 0.0, 1.0)));
    }
  }
}

// @section lights_body
#include <aomap_fragment>
float ashfoxSkyAtten = clamp(vAshfoxSkyAccess, 0.03, 1.0);
reflectedLight.indirectDiffuse *= ashfoxSkyAtten;
reflectedLight.indirectSpecular *= ashfoxSkyAtten;

// @section frag_body
#ifdef OPAQUE
  if (uAshfoxReceiverPass) gl_FragColor.a = ashfoxSsrReceiverWeight(material.roughness, (vec4(normal, 0.0) * viewMatrix).y);
#endif
#ifdef USE_FOG
  gl_FragColor.rgb = mix(gl_FragColor.rgb, vAshfoxAerial.rgb, vAshfoxAerial.a);
#endif
