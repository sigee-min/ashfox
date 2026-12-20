uniform vec3 uHaze;
uniform vec3 uGround;
uniform vec3 uZenith;
uniform vec3 uHorizon;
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
uniform float uMieHalo;
uniform float uAlpenglow;
uniform vec3 uGradeCool;
uniform vec3 uGradeWarm;
uniform float uRainHaze;
uniform float uAshfoxUnderwater;
uniform vec3 uAshfoxUnderwaterTint;
uniform sampler2D uSkyLut;
uniform float uHasSkyLut;
varying vec3 vDir;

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
float ashfoxRayleighPhase(float cosTheta) {
  return 0.0596831 * (1.0 + cosTheta * cosTheta);
}

// Cornette-Shanks Mie phase function matching aerial perspective forward scattering.
float ashfoxMiePhase(float cosTheta, float g) {
  float g2 = g * g;
  return 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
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
  float sunLift = smoothstep(-0.18, 0.06, sunDir.y);
  float nightScale = 1.0 - sunLift;
  vec3 nightBase = mix(vec3(0.0020, 0.0034, 0.0085), vec3(0.0007, 0.0014, 0.0042), 1.0 - exp(-mu * 2.8));
  vec3 nightGrad = mix(horizonTint, zenithTint, 1.0 - exp(-mu * 3.4));
  vec3 nightFloor = (nightBase + nightGrad * 0.012) * nightScale;
  if (sunLift <= 0.0) {
    return max(nightFloor, vec3(0.0));
  }
  float r0 = 6360.2;
  float tMax = ashfoxAtmoRayDist(r0, mu, 6420.0);
  float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  float phaseR = ashfoxRayleighPhase(cosTheta);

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

  vec3 rTerm = sumR * betaR * (18.0 * sunColor * sunLift);
  vec3 mTerm = sumM * (betaMScat * 18.0 * sunColor * sunLift);
  float mieRatio = length(mTerm) / max(length(rTerm) + length(mTerm), 0.0001);
  float mieG = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  vec3 scatter = rTerm * phaseR + mTerm * ashfoxMiePhase(cosTheta, mieG);
  float lowHorizon = exp(-mu * 5.5) * smoothstep(-0.08, 0.04, sunDir.y) * clamp(alpenglow, 0.0, 1.5);
  scatter += sunColor * vec3(0.24, 0.11, 0.03) * lowHorizon * (0.4 + 0.6 * max(cosTheta, 0.0));

  return max(scatter + nightFloor, vec3(0.0));
}

// @section clouds
// Deterministic 3D hashes for world-anchored gradient Perlin and cellular Worley fields.
vec3 ashfoxHash33(vec3 p) {
  p = vec3(
    dot(p, vec3(127.1, 311.7, 74.7)),
    dot(p, vec3(269.5, 183.3, 246.1)),
    dot(p, vec3(113.5, 271.9, 124.6))
  );
  return fract(sin(p) * 43758.5453123);
}

float ashfoxCloudRemap(float val, float lo, float hi, float newLo, float newHi) {
  return newLo + (val - lo) * (newHi - newLo) / max(hi - lo, 0.0001);
}

// Smooth 3D gradient Perlin noise in [0, 1] (zero 2D slice banding).
float ashfoxPerlin3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n000 = dot(ashfoxHash33(i + vec3(0.0, 0.0, 0.0)) * 2.0 - 1.0, f - vec3(0.0, 0.0, 0.0));
  float n100 = dot(ashfoxHash33(i + vec3(1.0, 0.0, 0.0)) * 2.0 - 1.0, f - vec3(1.0, 0.0, 0.0));
  float n010 = dot(ashfoxHash33(i + vec3(0.0, 1.0, 0.0)) * 2.0 - 1.0, f - vec3(0.0, 1.0, 0.0));
  float n110 = dot(ashfoxHash33(i + vec3(1.0, 1.0, 0.0)) * 2.0 - 1.0, f - vec3(1.0, 1.0, 0.0));
  float n001 = dot(ashfoxHash33(i + vec3(0.0, 0.0, 1.0)) * 2.0 - 1.0, f - vec3(0.0, 0.0, 1.0));
  float n101 = dot(ashfoxHash33(i + vec3(1.0, 0.0, 1.0)) * 2.0 - 1.0, f - vec3(1.0, 0.0, 1.0));
  float n011 = dot(ashfoxHash33(i + vec3(0.0, 1.0, 1.0)) * 2.0 - 1.0, f - vec3(0.0, 1.0, 1.0));
  float n111 = dot(ashfoxHash33(i + vec3(1.0, 1.0, 1.0)) * 2.0 - 1.0, f - vec3(1.0, 1.0, 1.0));
  float nx00 = mix(n000, n100, u.x);
  float nx10 = mix(n010, n110, u.x);
  float nx01 = mix(n001, n101, u.x);
  float nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z) * 0.5 + 0.5;
}

float ashfoxPerlinFbm3(vec3 p) {
  float s = 0.0;
  vec3 q = p;
  for (int i = 0; i < 3; i++) {
    float w = i == 0 ? 0.54 : (i == 1 ? 0.30 : 0.16);
    s += w * ashfoxPerlin3(q);
    q = i == 0 ? (q * 2.04 + vec3(11.3, 5.7, 17.1)) : (q * 2.07 + vec3(7.1, 13.4, 3.9));
  }
  return s;
}

// Inverted 3D Worley F1 cellular noise in [0, 1] for puffy billowing cloud lobes.
float ashfoxWorley3(vec3 p) {
  vec3 cell = floor(p);
  vec3 f = fract(p);
  float minD2 = 1.73;
  for (int z = -1; z <= 1; z++) {
    for (int y = -1; y <= 1; y++) {
      for (int x = -1; x <= 1; x++) {
        vec3 off = vec3(float(x), float(y), float(z));
        vec3 pt = off + ashfoxHash33(cell + off) * 0.85 + 0.075 - f;
        minD2 = min(minD2, dot(pt, pt));
      }
    }
  }
  return clamp(1.0 - sqrt(minD2), 0.0, 1.0);
}

// Altitude shaping: flat condensation base, rounded cumulus tops, deeper stratocumulus under storm cover.
float ashfoxCloudHeightProfile(float h01, float coverage, float stormDeck) {
  float baseIn = smoothstep(0.0, mix(0.14, 0.09, stormDeck), h01);
  float cumulusOut = 1.0 - smoothstep(mix(0.42, 0.72, coverage), mix(0.86, 1.0, coverage), h01);
  float anvilOut = 1.0 - smoothstep(0.76, 1.0, h01);
  return baseIn * mix(cumulusOut, anvilOut, stormDeck * 0.68);
}

// World-anchored 3D Perlin-Worley density with open sky gaps and crisp cauliflower erosion.
float ashfoxSampleCloudDensity(vec3 p, float h01, float coverage, float optDensity, float stormDeck, bool highDetail) {
  float profile = ashfoxCloudHeightProfile(h01, coverage, stormDeck);
  if (profile <= 0.002) return 0.0;
  float perlin = ashfoxPerlinFbm3(p);
  float worleyMacro = ashfoxWorley3(p * 1.15 + vec3(3.1, -1.7, 5.4));
  // Nubis-style Perlin-Worley carving: preserves open clear sky gaps instead of flattening into a sheet.
  float pw = clamp(perlin * 0.68 + worleyMacro * 0.52 - 0.18, 0.0, 1.0);
  float cov = clamp(coverage, 0.0, 1.0);
  float covLo = mix(0.68, 0.28, cov);
  float baseD = clamp((pw * (0.45 + 0.72 * profile) - covLo) / max(1.0 - covLo, 0.12), 0.0, 1.0);
  baseD *= profile;
  if (baseD <= 0.003) return 0.0;
  if (highDetail) {
    float erodeW = 0.70 * ashfoxWorley3(p * 2.85 + vec3(-4.2, 2.6, 8.7)) +
      0.30 * ashfoxPerlin3(p * 4.8 + vec3(9.4, -3.1, 1.8));
    float edgeMask = 1.0 - smoothstep(0.08, 0.72, baseD);
    baseD = clamp((baseD - (1.0 - erodeW) * 0.40 * edgeMask) / max(1.0 - (1.0 - erodeW) * 0.24 * edgeMask, 0.22), 0.0, 1.0);
    // Sharpen outer silhouette slightly so volumetric cumulus puffs read as sculpted lobes, not fog smudges.
    baseD = smoothstep(0.02, 0.46, baseD) * max(baseD, 0.35);
  }
  return baseD * optDensity;
}

// Analytic concentric spherical-shell intersection [tEnter, tExit] eliminating flat 2D horizon rings.
vec2 ashfoxCloudShellSpan(float dirY, float camY, float baseAlt, float slabThick) {
  float rPlanet = 18000.0;
  float rOrigin = rPlanet + clamp(camY, 0.0, baseAlt * 0.85);
  float rInner = rPlanet + baseAlt;
  float rOuter = rInner + slabThick;
  float mu = clamp(dirY, -1.0, 1.0);
  float tInner = -rOrigin * mu + sqrt(max(rOrigin * rOrigin * (mu * mu - 1.0) + rInner * rInner, 0.0));
  float tOuter = -rOrigin * mu + sqrt(max(rOrigin * rOrigin * (mu * mu - 1.0) + rOuter * rOuter, 0.0));
  float tEnter = max(0.0, tInner);
  float tExit = max(tEnter, min(tOuter, tEnter + 1800.0));
  return vec2(tEnter, tExit);
}

// Bounded 2-octave multiple scattering phase with crisp forward silver rim and cool back-scatter.
float ashfoxCloudPhase(float cosTheta, float octave) {
  float gFwd = octave < 0.5 ? 0.78 : 0.36;
  float gBack = octave < 0.5 ? -0.26 : -0.10;
  return mix(ashfoxMiePhase(cosTheta, gBack), ashfoxMiePhase(cosTheta, gFwd), 0.76);
}

// World-anchored 3D volumetric cloud transport with Beer-Powder extinction, 2-octave multiple
// scattering, silver rims, dark optical bases, early termination, and measured step budget.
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
  float jitterSeed
) {
  float optDensity = max(density, 0.0);
  if (dir.y <= 0.004 || coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4(0.0);
  }
  int steps = viewSteps > 32 ? 32 : viewSteps;
  int lSteps = lightSteps > 4 ? 4 : (lightSteps < 1 ? 1 : lightSteps);
  float cov = clamp(coverage, 0.0, 1.0);
  float stormDeck = smoothstep(0.66, 0.96, cov);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  float slabThick = mix(145.0, 290.0, cov);
  vec2 span = ashfoxCloudShellSpan(dir.y, camPos.y, baseAlt, slabThick);
  float marchLen = span.y - span.x;
  if (marchLen <= 1.0) return vec4(0.0);
  float stepLen = marchLen / float(steps);
  float distScale = smoothstep(0.0, 0.25, dir.y);
  float skyLum = clamp(dot(skyHorizon, vec3(0.2126, 0.7152, 0.0722)) * 2.4, 0.0, 1.0);
  float cloudDay = smoothstep(0.05, 0.38, skyLum);
  float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  float phase0 = ashfoxCloudPhase(cosTheta, 0.0);
  float phase1 = ashfoxCloudPhase(cosTheta, 1.0);
  float kContrast = max(contrast, 0.0);

  vec3 sunLit = mix(vec3(1.24, 1.26, 1.28), sunColor * 1.72, 0.40);
  float horLum = dot(skyHorizon, vec3(0.2126, 0.7152, 0.0722));
  vec3 stormLit = vec3(mix(max(horLum * 0.72, 0.095), 0.92, cloudDay));
  vec3 nightRim = mix(skyHorizon * 0.85, vec3(max(horLum * 0.65, 0.068)), 0.58);
  vec3 litColor = mix(mix(nightRim, sunLit, cloudDay), stormLit, stormDeck * 0.82);
  vec3 dayBase = mix(vec3(0.11, 0.125, 0.148), skyZenith * 0.36, 0.36);
  vec3 nightBase = mix(vec3(0.004, 0.0045, 0.0058), skyZenith * 0.10, 0.25);
  vec3 graphiteBase = vec3(mix(0.011, 0.068, cloudDay));
  vec3 ambBase = mix(mix(nightBase, dayBase, cloudDay), graphiteBase, stormDeck * 0.88) * mix(1.0, 0.62, stormDeck);

  vec3 lightDir = sunDir.y > 0.04 ? normalize(sunDir) : normalize(vec3(sunDir.x * 0.35, 0.80, sunDir.z * 0.35));
  // Higher world-anchored frequency produces distinct sculpted cumulus puffs and readable drift parallax.
  float invScale = 1.0 / max(slabThick * 1.05, 160.0);
  vec3 windOffset = vec3(windDir.x, 0.06, windDir.y) * (time * windSpeed * invScale);
  float sigma = mix(0.048, 0.062, stormDeck);
  float beerK = 1.75 + 0.72 * kContrast;

  float trans = 1.0;
  vec3 scatter = vec3(0.0);
  for (int i = 0; i < 32; i++) {
    if (i >= steps || trans < 0.02) break;
    float t = span.x + (float(i) + jitterSeed) * stepLen;
    vec3 worldP = camPos + dir * t;
    float rDist = length(vec3(worldP.x, worldP.y + 18000.0, worldP.z)) - 18000.0;
    float h01 = clamp((rDist - baseAlt) / slabThick, 0.0, 1.0);
    vec3 sampleP = worldP * invScale + windOffset;
    float d = ashfoxSampleCloudDensity(sampleP, h01, cov, optDensity, stormDeck, distScale > 0.05);
    if (d <= 0.002) continue;

    float odLight = 0.0;
    float lDist = slabThick * 0.14;
    for (int l = 0; l < 4; l++) {
      if (l >= lSteps) break;
      vec3 lp = worldP + lightDir * lDist;
      float lr = length(vec3(lp.x, lp.y + 18000.0, lp.z)) - 18000.0;
      float lh = clamp((lr - baseAlt) / slabThick, 0.0, 1.0);
      odLight += ashfoxSampleCloudDensity(lp * invScale + windOffset, lh, cov, optDensity, stormDeck, false) * (lDist * 0.012);
      lDist *= 1.85;
    }
    // Beer-Powder + bounded 2-octave multiple scattering for silver sunlit rims and dark optical bases.
    float powder = 1.0 - exp(-odLight * 2.2 * beerK);
    float ms0 = exp(-odLight * beerK) * phase0 * 1.18;
    float ms1 = exp(-odLight * beerK * 0.38) * (0.46 * phase1 + 0.22);
    float directEnergy = clamp((ms0 + ms1) * mix(0.50, 1.44, powder), 0.0, 3.0);
    float silverRim = pow(max(cosTheta, 0.0), 6.0) * exp(-odLight * 0.75) * (1.0 - smoothstep(0.18, 0.78, d / max(optDensity, 0.01)));
    float heightAmb = mix(0.24, 1.12, smoothstep(0.06, 0.86, h01));
    float litWeight = clamp(directEnergy * (0.58 + 0.42 * heightAmb), 0.0, 1.0);
    vec3 sampleCol = mix(ambBase * heightAmb, litColor * (0.76 + 0.72 * directEnergy), litWeight);
    sampleCol += litColor * silverRim * mix(0.22, 1.15, cloudDay);
    // Crisp storm breaks so overcast decks retain dramatic contrast instead of flat midgray.
    float breakGlow = (1.0 - smoothstep(0.08, 0.42, d / max(optDensity, 0.01))) * exp(-odLight * 0.9) * stormDeck;
    sampleCol += litColor * breakGlow * mix(0.20, 0.58, cloudDay);

    float stepTrans = exp(-d * stepLen * sigma);
    scatter += trans * sampleCol * (1.0 - stepTrans);
    trans *= stepTrans;
  }

  float distFade = exp(-max(span.x - 950.0, 0.0) * 0.00048);
  float horizonFade = smoothstep(0.008, 0.11, dir.y) * distFade;
  float alpha = clamp((1.0 - trans) * horizonFade, 0.0, 0.98);
  return vec4(scatter * horizonFade, alpha);
}

// Preserves the canonical 11-argument shader entry while delegating directly to the 3D volume transport.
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
  float time
) {
  int viewSteps = layerCount >= 3 ? 32 : (layerCount >= 2 ? 22 : (layerCount >= 1 ? 14 : 0));
  int lightSteps = layerCount >= 2 ? 4 : 3;
  float jitter = ashfoxHash21(dir.xz * 719.3 + dir.y * 313.7 + fract(time * 0.01));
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
    jitter
  );
}

// Physical solar disc and wide atmospheric forward Mie aureole for backlit daylight glare.
vec3 ashfoxEvalSunDisc(vec3 dir, vec3 sunDir, vec3 sunColor) {
  float sd = max(dot(dir, sunDir), 0.0);
  float vis = smoothstep(-0.02, 0.04, sunDir.y);
  float disc = smoothstep(0.9989, 0.99965, sd) * vis;
  float lowBoost = 1.0 + 0.95 * (1.0 - clamp(sunDir.y, 0.0, 1.0));
  float aureole =
    (pow(sd, 160.0) * 8.5 + pow(sd, 36.0) * 1.35 + pow(sd, 12.0) * 0.08) * lowBoost;
  return sunColor * (disc * 36.0 + aureole * vis);
}

void main() {
  vec3 dir = normalize(vDir);
  float h = dir.y;
  vec3 scatter;
  if (uHasSkyLut > 0.5) {
    float u = atan(dir.z, dir.x) * 0.15915494309189535 + 0.5;
    float v = clamp(asin(clamp(h, -1.0, 1.0)) * 0.3183098861837907 + 0.5, 0.5 / 64.0, 1.0 - 0.5 / 64.0);
    scatter = texture2D(uSkyLut, vec2(u, v)).rgb;
  } else {
    scatter = ashfoxEvalPhysicalSky(dir, uSunDir, uSunColor, uZenith, uHorizon, uMieHalo, uAlpenglow);
  }
  float storm = clamp(uRainHaze, 0.0, 1.0);
  float dayHaze = smoothstep(-0.12, 0.06, uSunDir.y);
  vec3 effSunColor = uSunColor * mix(1.0, 0.65, storm);
  float skySat = 1.0 - storm * 0.82;
  vec3 effZenith = mix(vec3(dot(uZenith, vec3(0.2126, 0.7152, 0.0722))), uZenith, skySat);
  vec3 effHorizon = mix(vec3(dot(uHorizon, vec3(0.2126, 0.7152, 0.0722))), uHorizon, skySat);
  vec3 effHaze = mix(vec3(dot(uHaze, vec3(0.2126, 0.7152, 0.0722))), uHaze, skySat);
  vec3 effGround = mix(vec3(dot(uGround, vec3(0.2126, 0.7152, 0.0722))), uGround, skySat);
  scatter = mix(scatter, vec3(dot(scatter, vec3(0.2126, 0.7152, 0.0722))), storm * 0.85) * mix(1.0, 0.65, storm * dayHaze);
  float effCover = mix(uCloudCover, max(uCloudCover, 0.92), storm);
  float effDensity = max(uCloudDensity, 0.0) * (1.0 + storm * 0.85);
  float effContrast = max(uCloudContrast, 0.0) * (1.0 + storm * 0.40);
  int viewSteps = uCloudSteps > 0 ? uCloudSteps : (uCloudLayers >= 3 ? 32 : (uCloudLayers >= 2 ? 22 : 14));
  int lightSteps = uCloudLightSteps > 0 ? uCloudLightSteps : (uCloudLayers >= 2 ? 4 : 3);
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  vec2 wDir = length(uCloudWindDir) > 0.001 ? normalize(uCloudWindDir) : vec2(0.9207, 0.3902);
  vec4 cloud = ashfoxEvalCloudVolume(
    viewSteps,
    lightSteps,
    uCloudCamPos,
    dir,
    uSunDir,
    effSunColor,
    effHorizon,
    effZenith,
    effCover,
    effDensity,
    effContrast,
    uCloudAltitude,
    uTime,
    wDir,
    max(uCloudWindSpeed, 0.0),
    ign
  );

  float nightHor = mix(0.032, 0.085, storm);
  vec3 col = mix(scatter, mix(effHaze * mix(nightHor, 1.0, dayHaze), effGround, 0.45), 1.0 - smoothstep(-0.18, 0.0, h));
  col = col * (1.0 - cloud.a) + cloud.rgb;

  float sunTrans = exp(-cloud.a * effDensity * 2.4);
  col += ashfoxEvalSunDisc(dir, uSunDir, effSunColor) * sunTrans;
  float skyLuma = clamp(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  col *= mix(uGradeCool, uGradeWarm, skyLuma);
  if (uRainHaze > 0.001) {
    float hazeLuma = dot(effHaze, vec3(0.2126, 0.7152, 0.0722));
    vec3 mistCol = mix(effHaze, vec3(hazeLuma), 0.78 + 0.22 * storm) * mix(nightHor, mix(0.68, 0.36, storm), dayHaze);
    float band = exp(-max(h, 0.0) * mix(5.6, 3.8, storm));
    col = mix(col, mistCol, clamp(uRainHaze * 0.62 * band, 0.0, 0.72));
  }
  if (uAshfoxUnderwater > 0.001) {
    col = mix(col, uAshfoxUnderwaterTint * 1.35, clamp(uAshfoxUnderwater * 0.92, 0.0, 0.92));
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
