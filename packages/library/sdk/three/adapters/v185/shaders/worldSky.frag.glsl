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
uniform float uAerialFogDensity;
uniform float uAerialHeightFalloff;
uniform float uAerialRefY;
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

const float ASHFOX_ATMO_PLANET_R_KM = 6360.0;
const float ASHFOX_ATMO_TOP_R_KM = 6420.0;
const float ASHFOX_SUN_ANGULAR_RADIUS_RAD = 0.004654211;
const float ASHFOX_HORIZON_REFRAC_RAD = 0.009948377;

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

// Exact circular solar disk fraction visible above the refracted curved planet horizon at heightM.
float ashfoxSolarDiskVis(float heightM, float sunDirY) {
  float dip = ashfoxHorizonDipRad(max(heightM, 0.0) * 0.001);
  float sunEl = asin(clamp(sunDirY, -1.0, 1.0));
  float x = clamp((sunEl + dip + ASHFOX_HORIZON_REFRAC_RAD) / ASHFOX_SUN_ANGULAR_RADIUS_RAD, -1.0, 1.0);
  return clamp(0.5 + (x * sqrt(max(1.0 - x * x, 0.0)) + asin(x)) * 0.3183098861837907, 0.0, 1.0);
}

// Refracted slant ray direction cosine clamped to the local horizon depression.
float ashfoxRefractedSunMu(float heightKm, float sunDirY) {
  float dip = ashfoxHorizonDipRad(heightKm);
  float sunEl = asin(clamp(sunDirY, -1.0, 1.0));
  float refracEl = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  return sin(max(sunEl + refracEl, -dip));
}

// Analytic 3-sample quadratic-spaced optical depth along the sun ray (R, M, ozone) — no LUT texture.
vec3 ashfoxSunOpticalDepth(float r, float muSun) {
  float tSun = ashfoxAtmoRayDist(r, muSun, ASHFOX_ATMO_TOP_R_KM);
  vec3 od = vec3(0.0);
  for (int j = 0; j < 3; j++) {
    float u = (float(j) + 0.5) / 3.0;
    float t = tSun * u * u;
    float ds = tSun * (2.0 * u / 3.0);
    float rSample = sqrt(max(r * r + 2.0 * r * t * muSun + t * t, ASHFOX_ATMO_PLANET_R_KM * ASHFOX_ATMO_PLANET_R_KM));
    float alt = max(rSample - ASHFOX_ATMO_PLANET_R_KM, 0.0);
    float dR = exp(-alt / 8.0);
    float dM = exp(-alt / 1.2);
    float dO = max(0.0, 1.0 - abs(alt - 25.0) / 15.0);
    od += vec3(dR, dM, dO) * ds;
  }
  return od;
}

// Altitude-dependent direct solar visibility times slant atmospheric optical transmittance.
vec3 ashfoxSolarDirectTrans(float heightM, float sunDirY, float mieHalo) {
  float vis = ashfoxSolarDiskVis(heightM, sunDirY);
  if (vis <= 0.0001) return vec3(0.0);
  float hKm = max(heightM, 0.0) * 0.001;
  float r = ASHFOX_ATMO_PLANET_R_KM + hKm;
  vec3 odSun = ashfoxSunOpticalDepth(r, ashfoxRefractedSunMu(hKm, sunDirY));
  float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  vec3 betaR = vec3(0.005802, 0.013558, 0.0331);
  float betaMExt = 0.00440 * mieScale;
  vec3 betaO = vec3(0.000650, 0.001881, 0.000085);
  vec3 tau = betaR * odSun.x + vec3(betaMExt * odSun.y) + betaO * odSun.z;
  return exp(-min(tau, vec3(40.0))) * vis;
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
  float nightScale = 1.0 - smoothstep(-0.18, 0.06, sunDir.y);
  vec3 nightBase = mix(vec3(0.0070, 0.0110, 0.0220), vec3(0.0022, 0.0040, 0.0100), 1.0 - exp(-mu * 2.8));
  vec3 nightGrad = mix(horizonTint, zenithTint, 1.0 - exp(-mu * 3.4));
  vec3 nightFloor = (nightBase + nightGrad * 0.012) * nightScale;
  if (ashfoxSolarDiskVis(60000.0, sunDir.y) <= 0.0001) {
    return max(nightFloor, vec3(0.0));
  }
  float r0 = ASHFOX_ATMO_PLANET_R_KM + 0.2;
  float tMax = ashfoxAtmoRayDist(r0, mu, ASHFOX_ATMO_TOP_R_KM);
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
  float muSun = clamp(sunDir.y, -1.0, 1.0);

  for (int i = 0; i < 8; i++) {
    float s0 = float(i) / 8.0;
    float s1 = float(i + 1) / 8.0;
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

    float sunVis = ashfoxSolarDiskVis(alt * 1000.0, muSun);
    if (sunVis > 0.0001) {
      vec3 odSun = ashfoxSunOpticalDepth(r, ashfoxRefractedSunMu(alt, muSun));
      vec3 odTotal = odView + odSun;
      vec3 tau = betaR * odTotal.x + vec3(betaMExt * odTotal.y) + betaO * odTotal.z;
      vec3 trans = exp(-min(tau, vec3(40.0))) * sunVis;
      sumR += trans * dR;
      sumM += trans * dM;
    }
  }

  // High-altitude Rayleigh scatter uses neutral solar luminance so low-sun horizons stay warm
  // while the upper sky remains cobalt blue.
  float sunLuma = max(dot(sunColor, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  vec3 rayleighSun = mix(sunColor, vec3(sunLuma), 0.85 * smoothstep(-0.02, 0.24, sunDir.y));
  vec3 rTerm = sumR * betaR * (18.0 * rayleighSun);
  vec3 mTerm = sumM * (betaMScat * 18.0 * sunColor);
  float mieRatio = length(mTerm) / max(length(rTerm) + length(mTerm), 0.0001);
  float mieG = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  vec3 scatter = rTerm * phaseR + mTerm * ashfoxMiePhase(cosTheta, mieG);
  float lowHorizon = exp(-mu * 5.5) * smoothstep(-0.08, 0.04, sunDir.y) * clamp(alpenglow, 0.0, 1.5);
  // Directional warm alpenglow toward the sun; keep anti-solar horizon crisp and blue.
  float sunAlign = 0.2 + 0.8 * pow(max(cosTheta, 0.0), 2.0);
  scatter += sunColor * vec3(0.24, 0.11, 0.03) * lowHorizon * sunAlign;

  return max(scatter + nightFloor, vec3(0.0));
}

// @section clouds
// World-space 3D density, shell geometry, and extinction helpers are injected from cloudDensity.glsl.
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

// Closed-form exponential height-fog optical depth matching aerial.core.glsl for cloud distance transmittance.
float ashfoxCloudHeightFogOd(float dist, float camY, float worldY, float refY, float density, float heightFalloff) {
  float d = max(dist, 0.0);
  float rho = max(density, 0.0);
  if (d <= 0.0 || rho <= 0.0) return 0.0;
  float lo = min(camY, worldY) - refY;
  float hi = max(camY, worldY) - refY;
  if (hi <= 0.0) return rho * d;
  float k = max(heightFalloff, 0.0);
  float below = lo < 0.0 ? -lo / (hi - lo) : 0.0;
  float h0 = max(lo, 0.0);
  float x = k * (hi - h0);
  float hTerm = x > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
  return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
}

// Evaluates single-sample cloud radiance from resolved diffuse sky scatter and altitude-dependent
// direct solar visibility/transmittance along the continuous solar direction (no fixed floors).
vec3 ashfoxEvalCloudLit(
  vec3 worldP,
  float h01,
  float detailWeight,
  vec3 camPos,
  vec3 lightDir,
  float baseAlt,
  float slabThick,
  float invScale,
  vec3 windOffset,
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
  vec3 sunColor,
  float mieHalo
) {
  float hM = max(ashfoxCloudShellAlt(worldP, camPos), 0.0);
  vec3 sunVis = ashfoxSolarDirectTrans(hM, lightDir.y, mieHalo);
  // Diffuse sky scatter occluded by overlying slab optical depth (no artificial brightness floor).
  float skyOcc = exp(-optDensity * sigmaEff * slabThick * (1.0 - smoothstep(0.04, 0.92, h01)) * 0.085);
  float ambAtten = mix(mix(0.34, 0.16, stormDeck), 1.0, smoothstep(0.06, 0.88, h01));
  vec3 ambRad = skyDiffuse * (ambAtten * mix(1.0, skyOcc, stormDeck));
  vec3 directRad = vec3(0.0);
  if (max(sunVis.r, max(sunVis.g, sunVis.b)) > 0.0001) {
    float odLight = 0.0;
    float lPrev = 0.0;
    float lDist = slabThick * 0.12;
    for (int l = 0; l < 4; l++) {
      if (l >= lSteps || odLight >= 20.0) break;
      float lSeg = lDist - lPrev;
      vec3 lp = worldP + lightDir * (0.5 * (lPrev + lDist));
      float rawLh = (ashfoxCloudShellAlt(lp, camPos) - baseAlt) / slabThick;
      if (rawLh >= 1.0 && lightDir.y > 0.0) break;
      if (rawLh <= 0.0 && lightDir.y < 0.0) break;
      if (rawLh > 0.0 && rawLh < 1.0) {
        odLight += ashfoxSampleCloudDensity(lp * invScale + windOffset, rawLh, cov, optDensity, stormDeck, detailWeight * 0.55) * (lSeg * sigmaEff);
      }
      lPrev = lDist;
      lDist *= 1.95;
    }
    // Energy-bounded 3-order Beer-Lambert multiple scattering (weights 1, 0.5, 0.25 normalized by 1.75).
    float ms = (exp(-odLight) * p0 + 0.50 * exp(-odLight * 0.45) * p1 + 0.25 * exp(-odLight * 0.2025) * p2) * 0.5714286;
    // Bounded Beer-Powder in [0.34, 1.0], fading off in forward scatter to preserve silver rims.
    float powder = mix(1.0, mix(0.34, 1.0, 1.0 - exp(-2.0 * odLight)), backMask * 0.62);
    directRad = (sunColor * sunVis * 1.50) * (ms * powder) * mix(1.0, 0.72, stormDeck);
  }
  return ambRad + directRad;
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
  float aerialRefY
) {
  float optDensity = max(density, 0.0);
  if (dir.y <= 0.008 || coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4(0.0);
  }
  int maxTotal = viewSteps > 128 ? 128 : viewSteps;
  int refineBudget = maxTotal >= 72 ? 4 : (maxTotal >= 40 ? 3 : 2);
  int maxBase = maxTotal > refineBudget ? maxTotal - refineBudget : 1;
  int lSteps = lightSteps > 4 ? 4 : (lightSteps < 1 ? 1 : lightSteps);
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, 0.0);
  float cov = layer.x;
  float stormDeck = smoothstep(0.66, 0.96, cov);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  float slabThick = layer.w;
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
  vec3 lightDir = length(sunDir) > 0.0001 ? normalize(sunDir) : vec3(0.0, 1.0, 0.0);
  float cosTheta = clamp(dot(dir, lightDir), -1.0, 1.0);
  // Precompute normalized dual-HG phase for 3 bounded scattering orders (decreasing anisotropy).
  float p0 = min(12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78, -0.32, 0.68), 3.6);
  float p1 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.48, -0.32 * 0.48, 0.68);
  float p2 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.2304, -0.32 * 0.2304, 0.68);
  float backMask = smoothstep(0.45, -0.35, cosTheta);

  vec3 windOffset = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  // Nyquist band-limit derived from ray step length in noise-space units so grazing rays never slice.
  float nyquistWeight = 1.0 - smoothstep(0.09, 0.24, stepLen * invScale);

  // Deterministic uniform strata with trapezoidal boundary/gradient midpoint refinement (zero jitter, zero skips).
  // Single density and light call sites keep shader IR compact for software LLVM JIT without altering output.
  float trans = 1.0;
  vec3 scatter = vec3(0.0);
  float prevD = 0.0;
  vec3 prevCol = vec3(0.0);
  float prevT = span.x;
  float prevY = camPos.y + dir.y * span.x;
  bool hasPrev = false;
  int i = 0;
  int phase = 0;
  float pendingT = 0.0;
  float pendingD = 0.0;
  for (int iter = 0; iter < 132; iter++) {
    if (trans < 0.004 || (phase == 0 && i >= steps)) break;
    float t = phase == 2 ? pendingT : (phase == 1 ? 0.5 * (prevT + pendingT) : span.x + (float(i) + 0.5) * stepLen);
    if (phase == 0) i += 1;
    vec3 worldP = camPos + dir * t;
    float h01 = clamp((ashfoxCloudShellAlt(worldP, camPos) - baseAlt) / slabThick, 0.0, 1.0);
    // Keep foreground/midground hero clouds crisply carved while suppressing far horizon shimmer and step slicing.
    float detailWeight = (1.0 - smoothstep(850.0, 2200.0, t)) * nyquistWeight;
    float d = phase == 2
      ? pendingD
      : ashfoxSampleCloudDensity(worldP * invScale + windOffset, h01, cov, optDensity, stormDeck, detailWeight);
    if (phase == 0) {
      if (d <= 0.002 && prevD <= 0.002) {
        prevD = 0.0;
        prevT = t;
        prevY = worldP.y;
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
      phase = phase == 1 ? 2 : 0;
    }
    float segLen = hasPrev ? (t - prevT) : (t - span.x);
    vec3 sampleCol = d > 0.002
      ? ashfoxEvalCloudLit(worldP, h01, detailWeight, camPos, lightDir, baseAlt, slabThick, invScale, windOffset, cov, optDensity, stormDeck, sigmaEff, lSteps, p0, p1, p2, backMask, skyDiffuse, sunColor, mieHalo)
      : vec3(0.0);
    float tau = (hasPrev ? 0.5 * (prevD + d) : 0.5 * d) * segLen * sigmaEff;
    if (tau > 0.0001) {
      float stepTrans = exp(-tau);
      vec3 segCol = (hasPrev && prevD > 0.002 && d > 0.002) ? 0.5 * (prevCol + sampleCol) : (d > 0.002 ? sampleCol : prevCol);
      float segT = hasPrev ? 0.5 * (prevT + t) : t;
      float segY = hasPrev ? 0.5 * (prevY + worldP.y) : worldP.y;
      float tAtmo = exp(-min(ashfoxCloudHeightFogOd(segT, camPos.y, segY, aerialRefY, aerialDensity, aerialFalloff), 40.0));
      scatter += trans * mix(skyScatter, segCol, tAtmo) * (1.0 - stepTrans);
      trans *= stepTrans;
    }
    prevD = d;
    prevCol = sampleCol;
    prevT = t;
    prevY = worldP.y;
    hasPrev = true;
  }
  if (trans >= 0.004 && prevD > 0.002) {
    float tailLen = max(span.y - prevT, 0.0);
    float tailTau = 0.5 * prevD * tailLen * sigmaEff;
    float tailTrans = exp(-tailTau);
    float segT = prevT + 0.5 * tailLen;
    float segY = camPos.y + dir.y * segT;
    float tAtmo = exp(-min(ashfoxCloudHeightFogOd(segT, camPos.y, segY, aerialRefY, aerialDensity, aerialFalloff), 40.0));
    scatter += trans * mix(skyScatter, prevCol, tAtmo) * (1.0 - tailTrans);
    trans *= tailTrans;
  }
  if (trans < 0.004) trans = 0.0;

  return vec4(scatter, clamp(1.0 - trans, 0.0, 1.0));
}

// Preserves the canonical 15-argument entry while delegating directly to the single transport path.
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
  float windSpeed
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
    0.0
  );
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
    7.5
  );
}

// Energy-bounded solar disc and directional forward Mie excess (g=0.94 minus LUT base g=0.78)
// weighted by atmospheric optical depth and strict above-horizon visibility.
vec3 ashfoxEvalSunDisc(vec3 dir, vec3 sunDir, vec3 sunColor, float mieHalo) {
  float sunVis = ashfoxSolarDiskVis(0.0, sunDir.y);
  float horizonVis = smoothstep(-0.004, 0.02, dir.y);
  float vis = sunVis * horizonVis;
  if (vis <= 0.0001) return vec3(0.0);
  float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  float muSun = clamp(sunDir.y, 0.0, 1.0);
  vec3 odSun = ashfoxSunOpticalDepth(ASHFOX_ATMO_PLANET_R_KM + 0.2, muSun);
  float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  vec3 tau = vec3(0.005802, 0.013558, 0.0331) * odSun.x + vec3(0.00440 * mieScale * odSun.y) + vec3(0.000650, 0.001881, 0.000085) * odSun.z;
  vec3 trans = exp(-min(tau, vec3(40.0)));
  vec3 discTrans = mix(vec3(1.0), trans, 0.55);
  float disc = smoothstep(0.99935, 0.99982, cosTheta);
  float mieExcess = max(ashfoxMiePhase(cosTheta, 0.94) - ashfoxMiePhase(cosTheta, 0.78), 0.0);
  float tauM = 0.003996 * mieScale * odSun.y;
  return sunColor * discTrans * (disc * 24.0 + mieExcess * tauM * 18.0) * vis;
}

void main() {
  vec3 dir = normalize(vDir);
  float h = dir.y;
  float storm = clamp(uRainHaze, 0.0, 1.0);
  float dayHaze = smoothstep(-0.12, 0.06, uSunDir.y);
  vec4 layer = ashfoxCloudLayerState(uCloudCover, uCloudDensity, uCloudContrast, storm);
  float effCover = layer.x;
  float effDensity = layer.y;
  float effContrast = layer.z;
  bool traceClouds = dir.y > 0.008 && effCover > 0.001 && effDensity > 0.001 && uCloudSteps > 0;
  vec3 sunHoriz = length(uSunDir.xz) > 0.001 ? normalize(vec3(uSunDir.x, 0.0, uSunDir.z)) : vec3(1.0, 0.0, 0.0);
  // Single call site samples view scatter (i=0) and hemisphere diffuse scatter (i=1..3) without sun disk or post.
  vec3 rawScatter = vec3(0.0);
  vec3 rawDiff = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    if (i > 0 && !traceClouds) break;
    vec3 sDir = i == 0
      ? dir
      : (i == 1 ? vec3(0.0, 1.0, 0.0) : (i == 2 ? normalize(vec3(sunHoriz.x, 0.08, sunHoriz.z)) : normalize(vec3(-sunHoriz.x, 0.08, -sunHoriz.z))));
    vec3 sCol;
    if (uHasSkyLut > 0.5) {
      float u = atan(sDir.z, sDir.x) * 0.15915494309189535 + 0.5;
      float v = clamp(asin(clamp(sDir.y, -1.0, 1.0)) * 0.3183098861837907 + 0.5, 0.5 / 64.0, 1.0 - 0.5 / 64.0);
      sCol = texture2D(uSkyLut, vec2(u, v)).rgb;
    } else {
      sCol = ashfoxEvalPhysicalSky(sDir, uSunDir, uSunColor, uZenith, uHorizon, uMieHalo, uAlpenglow);
    }
    if (i == 0) rawScatter = sCol;
    else rawDiff += sCol * (i == 1 ? 0.45 : (i == 2 ? 0.30 : 0.25));
  }
  vec3 effSunColor = uSunColor * mix(1.0, 0.65, storm);
  float skySat = 1.0 - storm * 0.82;
  vec3 effHaze = mix(vec3(dot(uHaze, vec3(0.2126, 0.7152, 0.0722))), uHaze, skySat);
  vec3 effGround = mix(vec3(dot(uGround, vec3(0.2126, 0.7152, 0.0722))), uGround, skySat);
  vec3 scatter = mix(rawScatter, vec3(dot(rawScatter, vec3(0.2126, 0.7152, 0.0722))), storm * 0.85) * mix(1.0, 0.65, storm * dayHaze);
  float nightStorm = storm * (1.0 - dayHaze);
  if (nightStorm > 0.001) {
    // Overcast storm clouds scatter moonlight/skyglow behind cloud breaks instead of pure black voids.
    vec3 stormSkyGlow = mix(vec3(0.085, 0.088, 0.095), vec3(0.16, 0.165, 0.178), smoothstep(0.0, 0.45, max(h, 0.0)));
    scatter = mix(scatter, max(scatter, stormSkyGlow), nightStorm * 0.9);
  }
  vec4 cloud = vec4(0.0);
  if (traceClouds) {
    vec3 skyDiff = mix(rawDiff, vec3(dot(rawDiff, vec3(0.2126, 0.7152, 0.0722))), storm * 0.85) * mix(1.0, 0.65, storm * dayHaze);
    vec2 wDir = length(uCloudWindDir) > 0.001 ? normalize(uCloudWindDir) : vec2(0.9207, 0.3902);
    cloud = ashfoxEvalCloudTransport(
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
      uMieHalo,
      uAerialFogDensity,
      uAerialHeightFalloff,
      uAerialRefY
    );
  }

  float nightHor = mix(0.032, 0.085, storm);
  vec3 col = mix(scatter, mix(effHaze * mix(nightHor, 1.0, dayHaze), effGround, 0.45), 1.0 - smoothstep(-0.04, 0.0, h));
  col = col * (1.0 - cloud.a) + cloud.rgb;

  float sunTrans = clamp(1.0 - cloud.a, 0.0, 1.0);
  col += ashfoxEvalSunDisc(dir, uSunDir, effSunColor, uMieHalo) * sunTrans;
  float skyLuma = clamp(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  col *= mix(uGradeCool, uGradeWarm, skyLuma);
  if (uRainHaze > 0.001) {
    float hazeLuma = dot(effHaze, vec3(0.2126, 0.7152, 0.0722));
    vec3 mistCol = mix(effHaze, vec3(hazeLuma), 0.78 + 0.22 * storm) * mix(nightHor, mix(0.68, 0.36, storm), dayHaze);
    if (nightStorm > 0.001) {
      mistCol = mix(mistCol, vec3(0.085), nightStorm * 0.9);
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
}
