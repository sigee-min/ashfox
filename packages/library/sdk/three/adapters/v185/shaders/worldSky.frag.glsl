uniform vec3 uHaze;
uniform vec3 uGround;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uTime;
uniform float uCloudCover;
uniform float uCloudAltitude;
uniform float uCloudDensity;
uniform float uCloudContrast;
uniform int uCloudLayers;
uniform vec3 uCloudCamPos;
uniform vec2 uCloudWindDir;
uniform float uCloudWindSpeed;
uniform int uCloudSteps;
uniform int uCloudLightSteps;
uniform float uAlpenglow;
uniform float uRainHaze;
uniform float uAerialFogDensity;
uniform float uAerialHeightFalloff;
uniform float uAerialRefY;
uniform float uAshfoxUnderwater;
uniform vec3 uAshfoxUnderwaterTint;
uniform vec3 uCloudSunLo;
uniform vec3 uCloudSunMid;
uniform vec3 uCloudSunHi;
uniform vec3 uCloudSunVis;
#ifdef ASHFOX_CLOUD_PASS
varying vec3 vNear;
varying vec3 vFar;
uniform float uCloudRadius;
layout(location = 0) out highp vec4 ashfoxCloudOut;
layout(location = 1) out highp vec4 ashfoxCodeOut;
#include <tonemapping_pars_fragment>
#else
varying vec3 vDir;
#endif
#ifdef ASHFOX_CLOUD_BLOCKS
uniform sampler2D uCloudLow;
uniform sampler2D uCloudMask;
uniform vec2 uCloudOrigin;

// The quarter-size clouds at a pixel, by Catmull-Rom over the block centres in nine bilinear reads.
vec4 ashfoxCloudUpsample(vec2 pixel) {
  vec2 size = vec2(textureSize(uCloudLow, 0));
  vec2 pos = pixel / 4.0;
  vec2 base = floor(pos - 0.5) + 0.5;
  vec2 f = pos - base;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 a = (base - 1.0) / size;
  vec2 b = (base + w2 / w12) / size;
  vec2 c = (base + 2.0) / size;
  vec4 sum = texture2D(uCloudLow, vec2(a.x, a.y)) * (w0.x * w0.y) + texture2D(uCloudLow, vec2(b.x, a.y)) * (w12.x * w0.y)
    + texture2D(uCloudLow, vec2(c.x, a.y)) * (w3.x * w0.y) + texture2D(uCloudLow, vec2(a.x, b.y)) * (w0.x * w12.y)
    + texture2D(uCloudLow, vec2(b.x, b.y)) * (w12.x * w12.y) + texture2D(uCloudLow, vec2(c.x, b.y)) * (w3.x * w12.y)
    + texture2D(uCloudLow, vec2(a.x, c.y)) * (w0.x * w3.y) + texture2D(uCloudLow, vec2(b.x, c.y)) * (w12.x * w3.y)
    + texture2D(uCloudLow, vec2(c.x, c.y)) * (w3.x * w3.y);
  return vec4(max(sum.rgb, vec3(0.0)), clamp(sum.a, 0.0, 1.0));
}
#endif

uniform sampler2D uSkyLut;
// The sky table: elevation along x, even in the square root of the view cosine; along y the three
// sky terms, what the sun disc takes from the sun path, and what a stage reads once.
vec4 ashfoxSkyTable(float dirY, float column) {
  float rows = float(textureSize(uSkyLut, 0).x);
  float s = sqrt(clamp((dirY - 0.001) / 0.999, 0.0, 1.0));
  return texture2D(uSkyLut, vec2((s * (rows - 1.0) + 0.5) / rows, (column + 0.5) / float(textureSize(uSkyLut, 0).y)));
}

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
// Local preview-only physical single-scattering Rayleigh/Mie + ozone sky and tiered 1..3 layer procedural clouds.
// @section physical
// @ashfox:generated-start skyPhysical
// Generated from packages/library/sdk/shader-core/skyPhysical.core.glsl (glsl); do not edit.
float ashfoxRayleighPhase(float cosTheta) {
  return 0.0596831 * (1.0 + cosTheta * cosTheta);
}

// Cornette-Shanks Mie phase function matching aerial perspective forward scattering.
float ashfoxMiePhase(float cosTheta, float g) {
  float g2 = g * g;
  return 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

const float ASHFOX_ATMO_PLANET_R_KM = 6360.0;
const float ASHFOX_ATMO_TOP_R_KM = 6420.0;
const float ASHFOX_SUN_ANGULAR_RADIUS_RAD = 0.004654211;
const float ASHFOX_HORIZON_REFRAC_RAD = 0.009948377;
const vec3 ASHFOX_STORM_GLOW_HORIZON = vec3(0.0008, 0.0012, 0.0024);
const vec3 ASHFOX_STORM_GLOW_ZENITH = vec3(0.0018, 0.0026, 0.0048);

// Moonless stormy night sky glow shared across sky dome, wet reflections, and SSR misses.
vec3 ashfoxNightStormGlow(float h) {
  float t = smoothstep(0.0, 0.45, max(h, 0.0));
  return mix(ASHFOX_STORM_GLOW_HORIZON, ASHFOX_STORM_GLOW_ZENITH, t);
}

// Analytic distance from radius r along direction cosine mu to concentric sphere of radius targetR.
float ashfoxAtmoRayDist(float r, float mu, float targetR) {
  float disc = r * r * (mu * mu - 1.0) + targetR * targetR;
  return max(-r * mu + sqrt(max(disc, 0.0)), 0.0);
}

// Local horizon depression acos(R/(R+h)) computed stably without float32 cancellation.
float ashfoxHorizonDipRad(float heightKm) {
  float h = max(heightKm, 0.0);
  float r = ASHFOX_ATMO_PLANET_R_KM + h;
  return asin(clamp(sqrt(max(h * (2.0 * ASHFOX_ATMO_PLANET_R_KM + h), 0.0)) / r, 0.0, 1.0));
}

// Exact circular solar disk fraction visible above the refracted curved planet horizon.
float ashfoxSolarDiskVisFromDip(float dip, float sunEl) {
  float x = (sunEl + dip + ASHFOX_HORIZON_REFRAC_RAD) / ASHFOX_SUN_ANGULAR_RADIUS_RAD;
  if (x >= 1.0) return 1.0;
  if (x <= -1.0) return 0.0;
  return clamp(0.5 + (x * sqrt(max(1.0 - x * x, 0.0)) + asin(x)) * 0.3183098861837907, 0.0, 1.0);
}

// Exact circular solar disk fraction visible above the refracted curved planet horizon at heightM.
float ashfoxSolarDiskVis(float heightM, float sunDirY) {
  float dip = ashfoxHorizonDipRad(max(heightM, 0.0) * 0.001);
  float sunEl = asin(clamp(sunDirY, -1.0, 1.0));
  return ashfoxSolarDiskVisFromDip(dip, sunEl);
}

// Refracted slant ray direction cosine clamped to the local horizon depression.
float ashfoxRefractedSunMu(float heightKm, float sunDirY) {
  float dip = ashfoxHorizonDipRad(heightKm);
  float sunEl = asin(clamp(sunDirY, -1.0, 1.0));
  float refracEl = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  return sin(max(sunEl + refracEl, -dip));
}

// Optical depth along the sun ray (R, M, ozone) from the given count of quadratically spaced points.
vec3 ashfoxSunOpticalDepth(float r, float muSun, int samples) {
  float tSun = ashfoxAtmoRayDist(r, muSun, ASHFOX_ATMO_TOP_R_KM);
  vec3 od = vec3(0.0);
  for (int j = 0; j < samples; j++) {
    float u = (float(j) + 0.5) / float(samples);
    float t = tSun * u * u;
    float ds = tSun * (2.0 * u / float(samples));
    float rSample = sqrt(max(r * r + 2.0 * r * t * muSun + t * t, ASHFOX_ATMO_PLANET_R_KM * ASHFOX_ATMO_PLANET_R_KM));
    float alt = max(rSample - ASHFOX_ATMO_PLANET_R_KM, 0.0);
    float dR = exp(-alt / 8.0);
    float dM = exp(-alt / 1.2);
    float dO = max(0.0, 1.0 - abs(alt - 25.0) / 15.0);
    od += vec3(dR, dM, dO) * ds;
  }
  return od;
}

// Slant atmospheric optical transmittance (without solar disk horizon occlusion).
vec3 ashfoxSunOdTrans(float heightM, float sunEl, float refracEl, float betaMExt, int sunSamples) {
  float hKm = max(heightM, 0.0) * 0.001;
  float r = ASHFOX_ATMO_PLANET_R_KM + hKm;
  float dip = ashfoxHorizonDipRad(hKm);
  vec3 odSun = ashfoxSunOpticalDepth(r, sin(max(sunEl + refracEl, -dip)), sunSamples);
  vec3 betaR = vec3(0.005802, 0.013558, 0.0331);
  vec3 betaO = vec3(0.000650, 0.001881, 0.000085);
  vec3 tau = betaR * odSun.x + vec3(betaMExt * odSun.y) + betaO * odSun.z;
  return exp(-min(tau, vec3(40.0)));
}

// Altitude-dependent direct solar visibility times slant atmospheric optical transmittance.
vec3 ashfoxSolarDirectTrans(float heightM, float sunDirY, float mieHalo, int sunSamples) {
  float vis = ashfoxSolarDiskVis(heightM, sunDirY);
  if (vis <= 0.0001) return vec3(0.0);
  float sunEl = asin(clamp(sunDirY, -1.0, 1.0));
  float refracEl = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  float betaMExt = 0.00440 * (0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45);
  return ashfoxSunOdTrans(heightM, sunEl, refracEl, betaMExt, sunSamples) * vis;
}

// Physical single-scattering Rayleigh + Mie + ozone sky, in two parts. The terms hold everything that
// depends on the elevation of the view and are what a table by elevation stores; the phases hold
// everything that depends on the angle to the sun and are evaluated for each pixel.
// Always finite for sun elevations from -10 deg to 90 deg and monotonic in sun elevation.

// Columns: Rayleigh, Mie, and what takes no phase (multiple scattering and the night floor).
mat3 ashfoxSkyTerms(
  float elevationY,
  float sunDirY,
  vec3 sunColor,
  vec3 zenithTint,
  vec3 horizonTint,
  float mieHalo,
  int viewSamples,
  int sunSamples
) {
  float mu = clamp(elevationY, 0.001, 1.0);
  float nightScale = 1.0 - smoothstep(-0.18, 0.06, sunDirY);
  vec3 nightFloor = vec3(0.0);
  if (nightScale > 0.0) {
    vec3 nightBase = mix(vec3(0.0025, 0.0045, 0.0120), vec3(0.0008, 0.0016, 0.0055), 1.0 - exp(-mu * 2.8));
    vec3 nightGrad = mix(horizonTint, zenithTint, 1.0 - exp(-mu * 3.4));
    nightFloor = (nightBase + nightGrad * 0.006) * nightScale;
  }
  if (ashfoxSolarDiskVis(60000.0, sunDirY) <= 0.0001) {
    return mat3(vec3(0.0), vec3(0.0), nightFloor);
  }
  float r0 = ASHFOX_ATMO_PLANET_R_KM + 0.2;
  float tMax = ashfoxAtmoRayDist(r0, mu, ASHFOX_ATMO_TOP_R_KM);
  vec3 betaR = vec3(0.005802, 0.013558, 0.0331);
  float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  float betaMScat = 0.003996 * mieScale;
  float betaMExt = 0.00440 * mieScale;
  vec3 betaO = vec3(0.000650, 0.001881, 0.000085);

  vec3 sumR = vec3(0.0);
  vec3 sumM = vec3(0.0);
  vec3 odView = vec3(0.0);
  float muSun = clamp(sunDirY, -1.0, 1.0);
  float sunEl = asin(muSun);
  float refracEl = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  float sunRefracEl = sunEl + refracEl;
  float sinSunRefrac = sin(sunRefracEl);
  bool sunAlwaysVis = sunEl + ASHFOX_HORIZON_REFRAC_RAD >= ASHFOX_SUN_ANGULAR_RADIUS_RAD;

  for (int i = 0; i < viewSamples; i++) {
    float s0 = float(i) / float(viewSamples);
    float s1 = float(i + 1) / float(viewSamples);
    float t0 = tMax * s0 * s0;
    float t1 = tMax * s1 * s1;
    float tMid = 0.5 * (t0 + t1);
    float ds = t1 - t0;

    float r = sqrt(max(r0 * r0 + 2.0 * r0 * tMid * mu + tMid * tMid, ASHFOX_ATMO_PLANET_R_KM * ASHFOX_ATMO_PLANET_R_KM));
    float alt = max(r - ASHFOX_ATMO_PLANET_R_KM, 0.0);
    float dR = exp(-alt / 8.0) * ds;
    float dM = exp(-alt / 1.2) * ds;
    float dO = max(0.0, 1.0 - abs(alt - 25.0) / 15.0) * ds;
    odView += vec3(dR, dM, dO);

    float sunVis = 1.0;
    float muSC = sinSunRefrac;
    if (!sunAlwaysVis) {
      float sinDip = clamp(sqrt(max(alt * (2.0 * ASHFOX_ATMO_PLANET_R_KM + alt), 0.0)) / r, 0.0, 1.0);
      float dip = asin(sinDip);
      sunVis = ashfoxSolarDiskVisFromDip(dip, sunEl);
      if (sunRefracEl < -dip) muSC = -sinDip;
    }
    if (sunVis > 0.0001) {
      vec3 odSun = ashfoxSunOpticalDepth(r, muSC, sunSamples);
      vec3 odTotal = odView + odSun;
      vec3 tau = betaR * odTotal.x + vec3(betaMExt * odTotal.y) + betaO * odTotal.z;
      vec3 trans = exp(-min(tau, vec3(40.0))) * sunVis;
      sumR += trans * dR;
      sumM += trans * dM;
    }
  }

  // Atmospheric scattering integrates top-of-atmosphere solar irradiance (sunLuma);
  // passing pre-reddened ground sunColor would double-attenuate blue wavelengths via odSun.
  float sunLuma = max(dot(sunColor, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  vec3 rayleighSun = vec3(sunLuma);
  vec3 rTerm = sumR * betaR * (18.0 * rayleighSun);
  vec3 mTerm = sumM * (betaMScat * 18.0 * sunColor);
  // 2nd-order isotropic Rayleigh multiple scattering derived from betaR and zenith-lit optical depth;
  // prevents low-elevation horizon rays from turning ochre/greenish-yellow when single-scatter blue extinguishes.
  vec3 odZ = ashfoxSunOpticalDepth(r0, max(sinSunRefrac, 0.25), sunSamples);
  float msGate = smoothstep(-0.08, 0.12, sunDirY);
  vec3 trZ = exp(-min(betaR * odZ.x * 0.3 + vec3(betaMExt * odZ.y * 0.3), vec3(40.0)));
  vec3 msTerm = (vec3(1.0) - exp(-min(betaR * odView.x, vec3(40.0))))
    * (betaR / 0.0331) * trZ * (sunLuma * (18.0 * 0.0596831 * 0.9 * 0.65) * msGate);
  return mat3(rTerm, mTerm, msTerm + nightFloor);
}

vec3 ashfoxSkyFromTerms(vec3 dir, vec3 sunDir, vec3 sunColor, float alpenglow, mat3 terms) {
  float mu = clamp(dir.y, 0.001, 1.0);
  float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  vec3 rTerm = terms[0];
  vec3 mTerm = terms[1];
  float mieRatio = length(mTerm) / max(length(rTerm) + length(mTerm), 0.0001);
  float mieG = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  vec3 scatter = rTerm * ashfoxRayleighPhase(cosTheta) + mTerm * ashfoxMiePhase(cosTheta, mieG) + terms[2];
  // Strictly low-sun directional alpenglow toward the sun; fades out before noon so day horizon stays cool.
  float lowHorizon = exp(-mu * 5.5) * smoothstep(-0.08, 0.04, sunDir.y) * smoothstep(0.38, 0.10, sunDir.y) * clamp(alpenglow, 0.0, 1.5);
  float cPos = max(cosTheta, 0.0);
  float sunAlign = cPos * cPos;
  scatter += sunColor * vec3(0.24, 0.11, 0.03) * lowHorizon * sunAlign;

  return max(scatter, vec3(0.0));
}

// Terms and phases at one pixel, for a caller without a table.
vec3 ashfoxEvalPhysicalSky(
  vec3 dir,
  vec3 sunDir,
  vec3 sunColor,
  vec3 zenithTint,
  vec3 horizonTint,
  float mieHalo,
  float alpenglow,
  int viewSamples,
  int sunSamples
) {
  mat3 terms = ashfoxSkyTerms(dir.y, sunDir.y, sunColor, zenithTint, horizonTint, mieHalo, viewSamples, sunSamples);
  return ashfoxSkyFromTerms(dir, sunDir, sunColor, alpenglow, terms);
}

// Energy-bounded solar disc and directional forward Mie excess (g=0.94 minus LUT base g=0.78)
// weighted by atmospheric optical depth and strict above-horizon visibility.

// What the disc takes from the sun path, the same for every pixel: rgb transmittance, a Mie depth.
vec4 ashfoxSunDiscTerms(vec3 sunDir, float mieHalo, int sunSamples) {
  float muSun = clamp(sunDir.y, 0.0, 1.0);
  vec3 odSun = ashfoxSunOpticalDepth(ASHFOX_ATMO_PLANET_R_KM + 0.2, muSun, sunSamples);
  float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  vec3 tau = vec3(0.005802, 0.013558, 0.0331) * odSun.x + vec3(0.00440 * mieScale * odSun.y) + vec3(0.000650, 0.001881, 0.000085) * odSun.z;
  vec3 trans = exp(-min(tau, vec3(40.0)));
  return vec4(trans, 0.003996 * mieScale * odSun.y);
}

vec3 ashfoxEvalSunDisc(vec3 dir, vec3 sunDir, vec3 sunColor, vec4 discTerms) {
  float sunVis = ashfoxSolarDiskVis(0.0, sunDir.y);
  float horizonVis = smoothstep(-0.004, 0.02, dir.y);
  float vis = sunVis * horizonVis;
  if (vis <= 0.0001) return vec3(0.0);
  float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  vec3 discTrans = mix(vec3(1.0), discTerms.rgb, 0.55);
  float disc = smoothstep(0.99935, 0.99982, cosTheta);
  float mieExcess = max(ashfoxMiePhase(cosTheta, 0.94) - ashfoxMiePhase(cosTheta, 0.78), 0.0);
  return sunColor * discTrans * (disc * 24.0 + mieExcess * discTerms.a * 18.0) * vis;
}
// @ashfox:generated-end skyPhysical

// @section clouds
// World-space 3D density, shell geometry, and extinction helpers are injected from cloudDensity.glsl.
// @ashfox:generated-start skyClouds
// Generated from packages/library/sdk/shader-core/skyClouds.core.glsl (glsl); do not edit.
// Normalized Henyey-Greenstein phase function (integrates to 1 over 4*pi sr).
float ashfoxCloudHg(float cosTheta, float g) {
  float gg = clamp(g, -0.92, 0.92);
  float g2 = gg * gg;
  float denom = max(1.0 + g2 - 2.0 * gg * clamp(cosTheta, -1.0, 1.0), 0.0004);
  return (1.0 - g2) / (12.566370614359172 * denom * sqrt(denom));
}

// Normalized dual Henyey-Greenstein mixture: forward silver rim lobe + broader opposing lobe.
float ashfoxCloudDualHg(float cosTheta, float gFwd, float gBack, float fwdWeight) {
  return mix(ashfoxCloudHg(cosTheta, gBack), ashfoxCloudHg(cosTheta, gFwd), clamp(fwdWeight, 0.0, 1.0));
}

// Phase function with isotropic = 1, c = cosine of view ray and sun.
float ashfoxCloudPhase(float g, float c) {
  float d = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (d * sqrt(d));
}

// The first three scattering orders toward the view. The first is the droplets' measured phase
// function, by the fit of Jendersie and d'Eon 2023 (doi 10.1145/3587421.3595409) at their diameter.
vec3 ashfoxCloudPhases(float c) {
  const float diameter = 10.0;
  float gHg = exp(-0.09905673 / (diameter - 1.67154));
  float gD = exp(-2.20679 / (diameter + 3.91029) - 0.428934);
  float alpha = exp(3.62489 - 8.29288 / (diameter + 5.52825));
  float weight = exp(-0.599085 / (diameter - 0.641583) - 0.665888);
  float broad = ashfoxCloudPhase(gD, c) * (1.0 + alpha * c * c) / (1.0 + alpha * (1.0 + 2.0 * gD * gD) / 3.0);
  float g2 = ASHFOX_CLOUD_ASYMMETRY * ASHFOX_CLOUD_ASYMMETRY;
  return vec3(mix(ashfoxCloudPhase(gHg, c), broad, weight), ashfoxCloudPhase(g2, c), ashfoxCloudPhase(g2 * ASHFOX_CLOUD_ASYMMETRY, c));
}

// The sun's light a cloud sample sends toward the view: the orders still beamed, and the rest as
// diffuse light. sunDepth is the optical depth toward the sun, columnDepth that of the whole column.
vec3 ashfoxCloudSunLight(vec3 sunRad, vec3 phases, float sunDepth, float columnDepth) {
  float t = sunDepth;
  float e = exp(-t);
  float beamed = e * (phases.x + t * phases.y + 0.5 * t * t * phases.z);
  float spread = 2.0 * max(ashfoxCloudDiffuse(t, max(columnDepth, t)) - e * (1.0 + t + 0.5 * t * t), 0.0);
  return sunRad * (beamed + spread);
}

// The sky's and the ground's light on the same sample, over the vertical depth of its column.
vec3 ashfoxCloudSkyLight(vec3 skyDiffuse, vec3 ground, float sunDirY, float sunDepth, float columnDepth) {
  float rise = max(sunDirY, 0.0);
  float u = sunDepth * rise;
  float w = max(columnDepth, sunDepth) * rise;
  return 0.5 * (skyDiffuse * ashfoxCloudDiffuse(u, w) + ground * (ashfoxCloudDiffuse(w, w) * ashfoxCloudDiffuse(w - u, w)));
}

// Evaluates hoisted closed-form exponential height-fog transmittance for upward cloud rays (dir.y > 0).
float ashfoxCloudAerialTrans(float segT, float fogRho, float fogTCross, float fogKd, float fogInvKd, float fogExpH0) {
  if (fogRho <= 0.0) return 1.0;
  float od = fogRho * min(segT, fogTCross);
  float s = segT - fogTCross;
  if (s > 0.0) {
    float x = fogKd * s;
    float hTerm = ((x > 0.001) ? ((1.0 - exp(-x)) * fogInvKd) : (s * (1.0 - 0.5 * x + x * x * 0.1666667)));
    od += fogExpH0 * hTerm;
  }
  return exp(-min(od, 40.0));
}

// Evaluates single-sample cloud radiance from resolved diffuse sky scatter and slab-interpolated
// direct solar visibility/transmittance along the continuous solar direction (no fixed floors).
vec3 ashfoxEvalCloudLit(
  vec3 baseSampleP,
  vec3 stepSampleP,
  float relR2,
  float relDotL,
  float hM,
  float h01,
  float lDetail,
  float lightDirY,
  float baseAlt,
  float slabThick,
  float invSlabThick,
  float cov,
  float optDensity,
  float stormDeck,
  float sigmaEff,
  int lSteps,
  float p0,
  float p1,
  float p2,
  float backMask,
  vec3 skyDiffuse,
  float ambLo,
  float skyOccScale,
  bool sunActive,
  vec3 sunC0,
  vec3 sunC1,
  vec3 sunC2,
  vec3 sunVisParams
) {
  // Diffuse sky scatter occluded by overlying slab optical depth (no artificial brightness floor).
  float ambAtten = mix(ambLo, 1.0, smoothstep(0.06, 0.88, h01));
  float skyOcc = ((stormDeck > 0.0001) ? (mix(1.0, exp(skyOccScale * (1.0 - smoothstep(0.04, 0.92, h01))), stormDeck)) : (1.0));
  vec3 ambRad = skyDiffuse * (ambAtten * skyOcc);
  if (!sunActive) return ambRad;
  vec3 sunRad = max(sunC0 + h01 * (sunC1 + h01 * sunC2), vec3(0.0));
  if (sunVisParams.x < 0.9999) {
    sunRad *= ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad(max(hM, 0.0) * 0.001), sunVisParams.z);
  }
  if (max(sunRad.r, max(sunRad.g, sunRad.b)) <= 0.0001) return ambRad;
  float odLight = 0.0;
  float lPrev = 0.0;
  float lDist = slabThick * 0.12;
  for (int l = 0; l < 4; l++) {
    if (l >= lSteps || odLight >= 20.0) break;
    float lMid = 0.5 * (lPrev + lDist);
    float rawLh = (sqrt(max(relR2 + relDotL * lMid + lMid * lMid, 0.0)) - 18000.0 - baseAlt) * invSlabThick;
    if (rawLh >= 1.0 && lightDirY > 0.0) break;
    if (rawLh <= 0.0 && lightDirY < 0.0) break;
    if (rawLh > 0.0 && rawLh < 1.0) {
      odLight += ashfoxSampleCloudDensity(baseSampleP + stepSampleP * lMid, rawLh, cov, optDensity, stormDeck, lDetail) * ((lDist - lPrev) * sigmaEff);
    }
    lPrev = lDist;
    lDist *= 1.95;
  }
  // Energy-bounded 3-order Beer-Lambert multiple scattering (weights 1, 0.5, 0.25 normalized by 1.75).
  float ms = (exp(-odLight) * p0 + 0.50 * exp(-odLight * 0.45) * p1 + 0.25 * exp(-odLight * 0.2025) * p2) * 0.5714286;
  // Bounded Beer-Powder in [0.34, 1.0], fading off in forward scatter to preserve silver rims.
  float powder = mix(1.0, mix(0.34, 1.0, 1.0 - exp(-2.0 * odLight)), backMask * 0.62);
  return ambRad + sunRad * (ms * powder);
}

// The largest error the early end of the march may add, in linear scene radiance.
const float ASHFOX_CLOUD_STOP_ERROR = 0.002;

// Shared volumetric cloud march using precomputed slab solar transmittance (zero per-sample sun OD).
vec4 ashfoxEvalCloudTransportSlab(
  int viewSteps,
  int lightSteps,
  vec3 camPos,
  vec3 dir,
  vec3 sunDir,
  vec3 sunColor,
  vec3 skyDiffuse,
  vec3 skyScatter,
  float coverage,
  float density,
  float contrast,
  float altitude,
  float time,
  vec2 windDir,
  float windSpeed,
  float aerialDensity,
  float aerialFalloff,
  float aerialRefY,
  vec3 sunOdLo,
  vec3 sunOdMid,
  vec3 sunOdHi,
  vec3 sunVisParams,
  vec3 sunDisc
) {
  float optDensity = max(density, 0.0);
  if (dir.y <= 0.008 || coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4(0.0);
  }
  int maxTotal = ((viewSteps > 128) ? (128) : (viewSteps));
  int refineBudget = ((maxTotal >= 72) ? (4) : (((maxTotal >= 40) ? (3) : (2))));
  int maxBase = ((maxTotal > refineBudget) ? (maxTotal - refineBudget) : (1));
  int lSteps = ((lightSteps > 4) ? (4) : (((lightSteps < 1) ? (1) : (lightSteps))));
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, 0.0);
  float cov = layer.x;
  float stormDeck = smoothstep(0.66, 0.96, cov);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  float slabThick = layer.w;
  float invSlabThick = 1.0 / slabThick;
  vec2 span = ashfoxCloudShellSpan(dir.y, camPos.y, baseAlt, slabThick);
  float marchLen = span.y - span.x;
  if (marchLen <= 1.0) return vec4(0.0);
  float invScale = ashfoxCloudInvScale(slabThick);
  float sigmaEff = ashfoxCloudEffectiveSigma(stormDeck, layer.z);
  // Optical-depth-aware footprint spacing: keep dense storm decks at full 0.055-cell resolution
  // while scaling optically thinner fair skies cleanly inside [0.055, 0.120] within maxBase.
  float sigmaRef = max(optDensity * sigmaEff, 0.01);
  float effCell = clamp(0.008 / sigmaRef, 0.055, 0.120);
  float footprintSteps = ceil(marchLen * invScale / effCell);
  int steps = int(clamp(footprintSteps, float(min(14, maxBase)), float(maxBase)));
  float stepLen = marchLen / float(steps);
  vec3 lightDir = vec3(0.0, 1.0, 0.0);
  if (length(sunDir) > 0.0001) {
    lightDir = normalize(sunDir);
  }
  bool sunActive = sunVisParams.y > 0.0001;
  float p0 = 0.0;
  float p1 = 0.0;
  float p2 = 0.0;
  float backMask = 0.0;
  float twoCosTheta = 0.0;
  vec3 sunC0 = vec3(0.0);
  vec3 sunC1 = vec3(0.0);
  vec3 sunC2 = vec3(0.0);
  if (sunActive) {
    float cosTheta = clamp(dot(dir, lightDir), -1.0, 1.0);
    twoCosTheta = 2.0 * dot(dir, lightDir);
    // Precompute normalized dual-HG phase for 3 bounded scattering orders (decreasing anisotropy).
    p0 = min(12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78, -0.32, 0.68), 3.6);
    p1 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.48, -0.32 * 0.48, 0.68);
    p2 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.2304, -0.32 * 0.2304, 0.68);
    backMask = smoothstep(0.45, -0.35, cosTheta);
    vec3 sunScale = sunColor * (1.50 * mix(1.0, 0.72, stormDeck));
    sunC0 = sunOdLo * sunScale;
    sunC1 = (-3.0 * sunOdLo + 4.0 * sunOdMid - sunOdHi) * sunScale;
    sunC2 = (2.0 * (sunOdLo - 2.0 * sunOdMid + sunOdHi)) * sunScale;
  }
  float ambLo = mix(0.34, 0.16, stormDeck);
  float skyOccScale = ((stormDeck > 0.0001) ? (-optDensity * sigmaEff * slabThick * 0.085) : (0.0));

  vec3 windOffset = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  vec3 camSampleP = camPos * invScale + windOffset;
  vec3 dirSampleP = dir * invScale;
  vec3 stepSampleP = lightDir * invScale;
  float rCam = 18000.0 + camPos.y;
  float rCam2 = rCam * rCam;
  float twoRCamMu = 2.0 * rCam * dir.y;
  float twoRCamLightY = 2.0 * rCam * lightDir.y;
  // Hoist closed-form aerial height-fog invariants (dir.y > 0.008 guarantees upward rays).
  float fogRho = max(aerialDensity, 0.0);
  float fogK = max(aerialFalloff, 0.0);
  float fogLo = camPos.y - aerialRefY;
  float fogTCross = ((fogLo < 0.0) ? (-fogLo / dir.y) : (0.0));
  float fogKd = fogK * dir.y;
  float fogInvKd = ((fogKd > 0.000001) ? (1.0 / max(fogKd, 0.000001)) : (0.0));
  float fogExpH0 = ((fogRho > 0.0) ? (fogRho * exp(-fogK * max(fogLo, 0.0))) : (0.0));
  // Nyquist band-limit derived from ray step length in noise-space units so grazing rays never slice.
  float nyquistWeight = 1.0 - smoothstep(0.09, 0.24, stepLen * invScale);

  // Deterministic even strata with trapezoidal boundary/gradient midpoint refinement (zero jitter, zero skips).
  // Single density and light call sites keep shader IR compact for software LLVM JIT without altering output.
  float trans = 1.0;
  // The transmittance at which light is no longer gathered; past it only the density is read, and
  // what was gathered stands for the whole of the opacity. The march ends once what is left of the
  // radiance behind the ray is within the stop error, so only a ray at the sun reads far past it.
  vec3 behind = skyScatter + sunDisc;
  float stopTrans = ASHFOX_CLOUD_STOP_ERROR / max(1.0, max(behind.r, max(behind.g, behind.b)));
  float cut = 1.0;
  vec3 scatter = vec3(0.0);
  float prevD = 0.0;
  vec3 prevCol = vec3(0.0);
  float prevT = span.x;
  bool hasPrev = false;
  int i = 0;
  int phase = 0;
  float pendingT = 0.0;
  float pendingD = 0.0;
  for (int iter = 0; iter < 132; iter++) {
    if (trans < stopTrans || (phase == 0 && i >= steps)) break;
    float t = ((phase == 2) ? (pendingT) : (((phase == 1) ? (0.5 * (prevT + pendingT)) : (span.x + (float(i) + 0.5) * stepLen))));
    if (phase == 0) {
      i += 1;
    }
    float relR2 = max(rCam2 + (twoRCamMu + t) * t, 0.0);
    float hM = sqrt(relR2) - 18000.0;
    float h01 = clamp((hM - baseAlt) * invSlabThick, 0.0, 1.0);
    // Keep foreground/midground hero clouds crisply carved while suppressing far horizon shimmer and step slicing.
    float detailWeight = (1.0 - smoothstep(850.0, 2200.0, t)) * nyquistWeight;
    vec3 sampleP = camSampleP + dirSampleP * t;
    float d = pendingD;
    if (phase != 2) {
      d = ashfoxSampleCloudDensity(sampleP, h01, cov, optDensity, stormDeck, detailWeight);
    }
    if (phase == 0) {
      if (d <= 0.002 && prevD <= 0.002) {
        prevD = 0.0;
        prevT = t;
        hasPrev = true;
        continue;
      }
      if (hasPrev && refineBudget > 0 && trans > 0.04) {
        float segCheck = t - prevT;
        bool edgeCross = (prevD <= 0.002 && d > 0.002) || (prevD > 0.002 && d <= 0.002);
        bool steepJump = abs(d - prevD) * segCheck * sigmaEff > 0.30;
        if (edgeCross || steepJump) {
          refineBudget -= 1;
          pendingT = t;
          pendingD = d;
          phase = 1;
          continue;
        }
      }
    } else {
      phase = ((phase == 1) ? (2) : (0));
    }
    float segLen = ((hasPrev) ? (t - prevT) : (t - span.x));
    float tau = ((hasPrev) ? (0.5 * (prevD + d)) : (0.5 * d)) * segLen * sigmaEff;
    float segT = ((hasPrev) ? (0.5 * (prevT + t)) : (t));
    float tAtmo = ((tau > 0.0001) ? (ashfoxCloudAerialTrans(segT, fogRho, fogTCross, fogKd, fogInvKd, fogExpH0)) : (1.0));
    vec3 sampleCol = vec3(0.0);
    if (d > 0.002 && cut == 1.0) {
      sampleCol = skyScatter;
      if (tAtmo > 0.0001) {
        sampleCol = ashfoxEvalCloudLit(sampleP, stepSampleP, relR2, twoCosTheta * t + twoRCamLightY, hM, h01, detailWeight * 0.55, lightDir.y, baseAlt, slabThick, invSlabThick, cov, optDensity, stormDeck, sigmaEff, lSteps, p0, p1, p2, backMask, skyDiffuse, ambLo, skyOccScale, sunActive, sunC0, sunC1, sunC2, sunVisParams);
      }
    }
    if (tau > 0.0001) {
      float stepTrans = exp(-tau);
      vec3 segCol = ((hasPrev && prevD > 0.002 && d > 0.002) ? (0.5 * (prevCol + sampleCol)) : (((d > 0.002) ? (sampleCol) : (prevCol))));
      if (cut == 1.0) {
        scatter += trans * mix(skyScatter, segCol, tAtmo) * (1.0 - stepTrans);
      }
      trans *= stepTrans;
      if (cut == 1.0 && trans < ASHFOX_CLOUD_STOP_ERROR) {
        cut = trans;
      }
    }
    prevD = d;
    prevCol = sampleCol;
    prevT = t;
    hasPrev = true;
  }
  if (trans >= stopTrans && prevD > 0.002) {
    float tailLen = max(span.y - prevT, 0.0);
    float tailTau = 0.5 * prevD * tailLen * sigmaEff;
    float tailTrans = exp(-tailTau);
    float segT = prevT + 0.5 * tailLen;
    float tAtmo = ashfoxCloudAerialTrans(segT, fogRho, fogTCross, fogKd, fogInvKd, fogExpH0);
    if (cut == 1.0) {
      scatter += trans * mix(skyScatter, prevCol, tAtmo) * (1.0 - tailTrans);
    }
    trans *= tailTrans;
  }
  if (cut < 1.0) {
    scatter *= (1.0 - trans) / (1.0 - cut);
  }

  return vec4(scatter, clamp(1.0 - trans, 0.0, 1.0));
}

// Canonical world-anchored 3D volumetric cloud transport using deterministic bounded stratification,
// footprint-aware trapezoidal boundary/gradient refinement, altitude-dependent solar visibility,
// resolved sky diffuse scatter, and per-sample aerial transmittance independent of cloud opacity.
vec4 ashfoxEvalCloudTransport(
  int viewSteps,
  int lightSteps,
  vec3 camPos,
  vec3 dir,
  vec3 sunDir,
  vec3 sunColor,
  vec3 skyDiffuse,
  vec3 skyScatter,
  float coverage,
  float density,
  float contrast,
  float altitude,
  float time,
  vec2 windDir,
  float windSpeed,
  float mieHalo,
  float aerialDensity,
  float aerialFalloff,
  float aerialRefY,
  int sunSamples
) {
  float optDensity = max(density, 0.0);
  if (dir.y <= 0.008 || coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4(0.0);
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, 0.0);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  float slabThick = layer.w;
  float sy = 1.0;
  if (length(sunDir) > 0.0001) {
    sy = sunDir.y / length(sunDir);
  }
  float sunEl = asin(clamp(sy, -1.0, 1.0));
  float visLo = ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad(baseAlt * 0.001), sunEl);
  float visHi = ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad((baseAlt + slabThick) * 0.001), sunEl);
  vec3 odLo = vec3(0.0);
  vec3 odMid = vec3(0.0);
  vec3 odHi = vec3(0.0);
  if (visHi > 0.0001) {
    float refracEl = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
    float betaMExt = 0.00440 * (0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45);
    odLo = ashfoxSunOdTrans(baseAlt, sunEl, refracEl, betaMExt, sunSamples);
    odMid = ashfoxSunOdTrans(baseAlt + 0.5 * slabThick, sunEl, refracEl, betaMExt, sunSamples);
    odHi = ashfoxSunOdTrans(baseAlt + slabThick, sunEl, refracEl, betaMExt, sunSamples);
  }
  return ashfoxEvalCloudTransportSlab(
    viewSteps,
    lightSteps,
    camPos,
    dir,
    sunDir,
    sunColor,
    skyDiffuse,
    skyScatter,
    coverage,
    density,
    contrast,
    altitude,
    time,
    windDir,
    windSpeed,
    aerialDensity,
    aerialFalloff,
    aerialRefY,
    odLo,
    odMid,
    odHi,
    vec3(visLo, visHi, sunEl),
    ashfoxEvalSunDisc(dir, sunDir, sunColor, ashfoxSunDiscTerms(sunDir, mieHalo, sunSamples))
  );
}

// Preserves the canonical volume entry while delegating directly to the single transport path.
vec4 ashfoxEvalCloudVolume(
  int viewSteps,
  int lightSteps,
  vec3 camPos,
  vec3 dir,
  vec3 sunDir,
  vec3 sunColor,
  vec3 skyHorizon,
  vec3 skyZenith,
  float coverage,
  float density,
  float contrast,
  float altitude,
  float time,
  vec2 windDir,
  float windSpeed,
  int sunSamples
) {
  vec3 skyDiffuse = mix(skyHorizon, skyZenith, 0.45);
  vec3 skyScatter = mix(skyHorizon, skyZenith, smoothstep(0.0, 0.65, max(dir.y, 0.0)));
  return ashfoxEvalCloudTransport(
    viewSteps,
    lightSteps,
    camPos,
    dir,
    sunDir,
    sunColor,
    skyDiffuse,
    skyScatter,
    coverage,
    density,
    contrast,
    altitude,
    time,
    windDir,
    windSpeed,
    0.36,
    0.0,
    0.0,
    0.0,
    sunSamples
  );
}

// Preserves the canonical layer entry while delegating directly to the 3D volume transport.
vec4 ashfoxEvalCloudLayers(
  int layerCount,
  vec3 dir,
  vec3 sunDir,
  vec3 sunColor,
  vec3 skyHorizon,
  vec3 skyZenith,
  float coverage,
  float density,
  float contrast,
  float altitude,
  float time,
  int sunSamples
) {
  int viewSteps = ((layerCount >= 3) ? (32) : (((layerCount >= 2) ? (22) : (((layerCount >= 1) ? (14) : (0))))));
  int lightSteps = ((layerCount >= 2) ? (4) : (3));
  return ashfoxEvalCloudVolume(
    viewSteps,
    lightSteps,
    vec3(0.0),
    dir,
    sunDir,
    sunColor,
    skyHorizon,
    skyZenith,
    coverage,
    density,
    contrast,
    altitude,
    time,
    vec2(0.9207, 0.3902),
    7.5,
    sunSamples
  );
}
// @ashfox:generated-end skyClouds

void main() {
#ifdef ASHFOX_CLOUD_PASS
  vec3 along = normalize(vFar - vNear);
  float back = dot(vNear, along);
  vec3 vDir = vNear + along * (sqrt(max(back * back - dot(vNear, vNear) + uCloudRadius * uCloudRadius, 0.0)) - back);
#endif
  vec3 dir = normalize(vDir);
  float h = dir.y;
  float storm = clamp(uRainHaze, 0.0, 1.0);
  float dayHaze = smoothstep(-0.12, 0.06, uSunDir.y);
  vec4 layer = ashfoxCloudLayerState(uCloudCover, uCloudDensity, uCloudContrast, storm);
  float effCover = layer.x;
  float effDensity = layer.y;
  float effContrast = layer.z;
  bool traceClouds = dir.y > 0.008 && effCover > 0.001 && effDensity > 0.001 && uCloudSteps > 0;
  mat3 terms = mat3(ashfoxSkyTable(h, 0.0).rgb, ashfoxSkyTable(h, 1.0).rgb, ashfoxSkyTable(h, 2.0).rgb);
  vec3 rawScatter = ashfoxSkyFromTerms(dir, uSunDir, uSunColor, uAlpenglow, terms);
  vec3 effSunColor = uSunColor;
  vec3 effHaze = uHaze;
  vec3 effGround = uGround;
  vec3 scatter = rawScatter;
  float nightStorm = storm * (1.0 - dayHaze);
  if (nightStorm > 0.001) {
    // Moonless stormy night sky: faint cold slate silhouette only, zero daytime float.
    scatter = mix(scatter, max(scatter, ashfoxNightStormGlow(max(h, 0.0))), nightStorm * 0.9);
  }
  vec3 sunDisc = ashfoxEvalSunDisc(dir, uSunDir, effSunColor, ashfoxSkyTable(h, 3.0));
  vec4 cloud = vec4(0.0);
#ifdef ASHFOX_CLOUD_BLOCKS
  // March only the blocks the pass chose; elsewhere its quarter-size clouds stand for the pixel.
  vec2 pixel = gl_FragCoord.xy - uCloudOrigin;
  bool marched = texelFetch(uCloudMask, ivec2(pixel) / 4, 0).r > 0.5;
  if (!marched && traceClouds) cloud = ashfoxCloudUpsample(pixel);
  if (marched && traceClouds) {
#else
  if (traceClouds) {
#endif
    vec3 skyDiff = texelFetch(uSkyLut, ivec2(4, 4), 0).rgb;
    vec2 wDir = length(uCloudWindDir) > 0.001 ? normalize(uCloudWindDir) : vec2(0.9207, 0.3902);
    cloud = ashfoxEvalCloudTransportSlab(
      uCloudSteps,
      uCloudLightSteps,
      uCloudCamPos,
      dir,
      uSunDir,
      effSunColor,
      skyDiff,
      scatter,
      effCover,
      effDensity,
      effContrast,
      uCloudAltitude,
      uTime,
      wDir,
      max(uCloudWindSpeed, 0.0),
      uAerialFogDensity,
      uAerialHeightFalloff,
      uAerialRefY,
      uCloudSunLo,
      uCloudSunMid,
      uCloudSunHi,
      uCloudSunVis,
      sunDisc
    );
  }

#ifdef ASHFOX_CLOUD_PASS
  // The clouds, and the display codes of the sky with them, by which the blocks are chosen.
  vec3 shown = AgXToneMapping((scatter + sunDisc) * (1.0 - cloud.a) + cloud.rgb);
  ashfoxCloudOut = cloud;
  ashfoxCodeOut = vec4(sRGBTransferOETF(vec4(shown, 1.0)).rgb, 1.0);
#else
  float nightHor = mix(0.0006, 0.0018, storm);
  vec3 col = mix(scatter, mix(effHaze * mix(nightHor, 1.0, dayHaze), effGround, 0.45), 1.0 - smoothstep(-0.04, 0.0, h));
  col = col * (1.0 - cloud.a) + cloud.rgb;

  float sunTrans = clamp(1.0 - cloud.a, 0.0, 1.0);
  col += sunDisc * sunTrans;
  if (uRainHaze > 0.001) {
    float hazeLuma = dot(effHaze, vec3(0.2126, 0.7152, 0.0722));
    vec3 mistCol = mix(effHaze, vec3(hazeLuma), 0.78 + 0.22 * storm) * mix(nightHor, mix(0.68, 0.36, storm), dayHaze);
    if (nightStorm > 0.001) {
      mistCol = mix(mistCol, vec3(0.0012, 0.0016, 0.003), nightStorm * 0.9);
    }
    float band = exp(-max(h, 0.0) * mix(5.6, 3.8, storm));
    col = mix(col, mistCol, clamp(uRainHaze * 0.62 * band, 0.0, 0.72));
  }
  if (uAshfoxUnderwater > 0.001) {
    col = mix(col, uAshfoxUnderwaterTint * 1.35, clamp(uAshfoxUnderwater * 0.92, 0.0, 0.92));
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
#endif
}
