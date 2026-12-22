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

// Analytic 3-sample quadratic-spaced optical depth along the sun ray (R, M, ozone) — no LUT texture.
vec3 ashfoxSunOpticalDepth(float r, float muSun) {
  float tSun = ashfoxAtmoRayDist(r, muSun, ASHFOX_ATMO_TOP_R_KM);
  vec3 od = ashfoxVec3(0.0);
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

// Slant atmospheric optical transmittance (without solar disk horizon occlusion).
vec3 ashfoxSunOdTrans(float heightM, float sunEl, float refracEl, float betaMExt) {
  float hKm = max(heightM, 0.0) * 0.001;
  float r = ASHFOX_ATMO_PLANET_R_KM + hKm;
  float dip = ashfoxHorizonDipRad(hKm);
  vec3 odSun = ashfoxSunOpticalDepth(r, sin(max(sunEl + refracEl, -dip)));
  vec3 betaR = vec3(0.005802, 0.013558, 0.0331);
  vec3 betaO = vec3(0.000650, 0.001881, 0.000085);
  vec3 tau = betaR * odSun.x + ashfoxVec3(betaMExt * odSun.y) + betaO * odSun.z;
  return exp(-min(tau, ashfoxVec3(40.0)));
}

// Altitude-dependent direct solar visibility times slant atmospheric optical transmittance.
vec3 ashfoxSolarDirectTrans(float heightM, float sunDirY, float mieHalo) {
  float vis = ashfoxSolarDiskVis(heightM, sunDirY);
  if (vis <= 0.0001) return ashfoxVec3(0.0);
  float sunEl = asin(clamp(sunDirY, -1.0, 1.0));
  float refracEl = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  float betaMExt = 0.00440 * (0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45);
  return ashfoxSunOdTrans(heightM, sunEl, refracEl, betaMExt) * vis;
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
  vec3 nightFloor = ashfoxVec3(0.0);
  if (nightScale > 0.0) {
    vec3 nightBase = mix(vec3(0.0025, 0.0045, 0.0120), vec3(0.0008, 0.0016, 0.0055), 1.0 - exp(-mu * 2.8));
    vec3 nightGrad = mix(horizonTint, zenithTint, 1.0 - exp(-mu * 3.4));
    nightFloor = (nightBase + nightGrad * 0.006) * nightScale;
  }
  if (ashfoxSolarDiskVis(60000.0, sunDir.y) <= 0.0001) {
    return max(nightFloor, ashfoxVec3(0.0));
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

  vec3 sumR = ashfoxVec3(0.0);
  vec3 sumM = ashfoxVec3(0.0);
  vec3 odView = ashfoxVec3(0.0);
  float muSun = clamp(sunDir.y, -1.0, 1.0);
  float sunEl = asin(muSun);
  float refracEl = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  float sunRefracEl = sunEl + refracEl;
  float sinSunRefrac = sin(sunRefracEl);
  bool sunAlwaysVis = sunEl + ASHFOX_HORIZON_REFRAC_RAD >= ASHFOX_SUN_ANGULAR_RADIUS_RAD;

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

    float sunVis = 1.0;
    float muSC = sinSunRefrac;
    if (!sunAlwaysVis) {
      float sinDip = clamp(sqrt(max(alt * (2.0 * ASHFOX_ATMO_PLANET_R_KM + alt), 0.0)) / r, 0.0, 1.0);
      float dip = asin(sinDip);
      sunVis = ashfoxSolarDiskVisFromDip(dip, sunEl);
      if (sunRefracEl < -dip) muSC = -sinDip;
    }
    if (sunVis > 0.0001) {
      vec3 odSun = ashfoxSunOpticalDepth(r, muSC);
      vec3 odTotal = odView + odSun;
      vec3 tau = betaR * odTotal.x + ashfoxVec3(betaMExt * odTotal.y) + betaO * odTotal.z;
      vec3 trans = exp(-min(tau, ashfoxVec3(40.0))) * sunVis;
      sumR += trans * dR;
      sumM += trans * dM;
    }
  }

  // Atmospheric scattering integrates top-of-atmosphere solar irradiance (sunLuma);
  // passing pre-reddened ground sunColor would double-attenuate blue wavelengths via odSun.
  float sunLuma = max(dot(sunColor, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  vec3 rayleighSun = ashfoxVec3(sunLuma);
  vec3 rTerm = sumR * betaR * (18.0 * rayleighSun);
  vec3 mTerm = sumM * (betaMScat * 18.0 * sunColor);
  // 2nd-order isotropic Rayleigh multiple scattering derived from betaR and zenith-lit optical depth;
  // prevents low-elevation horizon rays from turning ochre/greenish-yellow when single-scatter blue extinguishes.
  vec3 odZ = ashfoxSunOpticalDepth(r0, max(sinSunRefrac, 0.25));
  float msGate = smoothstep(-0.08, 0.12, sunDir.y);
  vec3 trZ = exp(-min(betaR * odZ.x * 0.3 + ashfoxVec3(betaMExt * odZ.y * 0.3), ashfoxVec3(40.0)));
  vec3 msTerm = (ashfoxVec3(1.0) - exp(-min(betaR * odView.x, ashfoxVec3(40.0))))
    * (betaR / 0.0331) * trZ * (sunLuma * (18.0 * 0.0596831 * 0.9 * 0.65) * msGate);
  float mieRatio = length(mTerm) / max(length(rTerm) + length(mTerm), 0.0001);
  float mieG = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  vec3 scatter = rTerm * phaseR + mTerm * ashfoxMiePhase(cosTheta, mieG) + msTerm;
  // Strictly low-sun directional alpenglow toward the sun; fades out before noon so day horizon stays cool.
  float lowHorizon = exp(-mu * 5.5) * smoothstep(-0.08, 0.04, sunDir.y) * smoothstep(0.38, 0.10, sunDir.y) * clamp(alpenglow, 0.0, 1.5);
  float cPos = max(cosTheta, 0.0);
  float sunAlign = cPos * cPos;
  scatter += sunColor * vec3(0.24, 0.11, 0.03) * lowHorizon * sunAlign;

  return max(scatter + nightFloor, ashfoxVec3(0.0));
}

// Energy-bounded solar disc and directional forward Mie excess (g=0.94 minus LUT base g=0.78)
// weighted by atmospheric optical depth and strict above-horizon visibility.
vec3 ashfoxEvalSunDisc(vec3 dir, vec3 sunDir, vec3 sunColor, float mieHalo) {
  float sunVis = ashfoxSolarDiskVis(0.0, sunDir.y);
  float horizonVis = smoothstep(-0.004, 0.02, dir.y);
  float vis = sunVis * horizonVis;
  if (vis <= 0.0001) return ashfoxVec3(0.0);
  float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  float muSun = clamp(sunDir.y, 0.0, 1.0);
  vec3 odSun = ashfoxSunOpticalDepth(ASHFOX_ATMO_PLANET_R_KM + 0.2, muSun);
  float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  vec3 tau = vec3(0.005802, 0.013558, 0.0331) * odSun.x + ashfoxVec3(0.00440 * mieScale * odSun.y) + vec3(0.000650, 0.001881, 0.000085) * odSun.z;
  vec3 trans = exp(-min(tau, ashfoxVec3(40.0)));
  vec3 discTrans = mix(ashfoxVec3(1.0), trans, 0.55);
  float disc = smoothstep(0.99935, 0.99982, cosTheta);
  float mieExcess = max(ashfoxMiePhase(cosTheta, 0.94) - ashfoxMiePhase(cosTheta, 0.78), 0.0);
  float tauM = 0.003996 * mieScale * odSun.y;
  return sunColor * discTrans * (disc * 24.0 + mieExcess * tauM * 18.0) * vis;
}
