float ashfoxRayleighPhase(float cosTheta) {
  return 0.0596831 * (1.0 + cosTheta * cosTheta);
}

// Cornette-Shanks Mie phase function matching aerial perspective forward scattering.
float ashfoxMiePhase(float cosTheta, float g) {
  float g2 = g * g;
  return 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

// Planet rows: sphere radii (km) and solar angles (rad), Rayleigh and scale height,
// Mie scattering/extinction and layer widths, ozone absorption and peak altitude.
// Analytic distance from radius r along direction cosine mu to concentric sphere of radius targetR.
float ashfoxAtmoRayDist(float r, float mu, float targetR) {
  float disc = r * r * (mu * mu - 1.0) + targetR * targetR;
  return max(-r * mu + sqrt(max(disc, 0.0)), 0.0);
}

// Local horizon depression acos(R/(R+h)) computed stably without float32 cancellation.
float ashfoxHorizonDipRad(float heightKm) {
  float h = max(heightKm, 0.0);
  float r = ashfoxPlanet(0).x + h;
  return asin(clamp(sqrt(max(h * (2.0 * ashfoxPlanet(0).x + h), 0.0)) / r, 0.0, 1.0));
}

// Exact circular solar disk fraction visible above the refracted curved planet horizon.
float ashfoxSolarDiskVisFromDip(float dip, float sunEl) {
  float x = (sunEl + dip + ashfoxPlanet(0).w) / ashfoxPlanet(0).z;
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
  float refracEl = ashfoxPlanet(0).w * (1.0 - smoothstep(0.0, 0.25, sunEl));
  return sin(max(sunEl + refracEl, -dip));
}

// Optical depth along the sun ray (R, M, ozone) from the given count of quadratically spaced points.
vec3 ashfoxSunOpticalDepth(float r, float muSun, int samples) {
  float tSun = ashfoxAtmoRayDist(r, muSun, ashfoxPlanet(0).y);
  vec3 od = ashfoxVec3(0.0);
  for (int j = 0; j < samples; j++) {
    float u = (float(j) + 0.5) / float(samples);
    float t = tSun * u * u;
    float ds = tSun * (2.0 * u / float(samples));
    float rSample = sqrt(max(r * r + 2.0 * r * t * muSun + t * t, ashfoxPlanet(0).x * ashfoxPlanet(0).x));
    float alt = max(rSample - ashfoxPlanet(0).x, 0.0);
    float dR = exp(-alt / ashfoxPlanet(1).w);
    float dM = exp(-alt / ashfoxPlanet(2).z);
    float dO = max(0.0, 1.0 - abs(alt - ashfoxPlanet(3).w) / ashfoxPlanet(2).w);
    od += vec3(dR, dM, dO) * ds;
  }
  return od;
}

// Slant atmospheric optical transmittance (without solar disk horizon occlusion).
vec3 ashfoxSunOdTrans(float heightM, float sunEl, float refracEl, float betaMExt, int sunSamples) {
  float hKm = max(heightM, 0.0) * 0.001;
  float r = ashfoxPlanet(0).x + hKm;
  float dip = ashfoxHorizonDipRad(hKm);
  vec3 odSun = ashfoxSunOpticalDepth(r, sin(max(sunEl + refracEl, -dip)), sunSamples);
  vec3 betaR = ashfoxPlanet(1).xyz;
  vec3 betaO = ashfoxPlanet(3).xyz;
  vec3 tau = betaR * odSun.x + ashfoxVec3(betaMExt * odSun.y) + betaO * odSun.z;
  return exp(-min(tau, ashfoxVec3(40.0)));
}

// Altitude-dependent direct solar visibility times slant atmospheric optical transmittance.
vec3 ashfoxSolarDirectTrans(float heightM, float sunDirY, float mieHalo, int sunSamples) {
  float vis = ashfoxSolarDiskVis(heightM, sunDirY);
  if (vis <= 0.0001) return ashfoxVec3(0.0);
  float sunEl = asin(clamp(sunDirY, -1.0, 1.0));
  float refracEl = ashfoxPlanet(0).w * (1.0 - smoothstep(0.0, 0.25, sunEl));
  float betaMExt = ashfoxPlanet(2).y * (0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45);
  return ashfoxSunOdTrans(heightM, sunEl, refracEl, betaMExt, sunSamples) * vis;
}

// Physical single-scattering Rayleigh + Mie + ozone sky, in two parts. The terms hold everything that
// depends on the elevation of the view and are what a table by elevation stores; the phases hold
// everything that depends on the angle to the sun and are evaluated for each pixel.
// Always finite for sun elevations from -10 deg to 90 deg and monotonic in sun elevation.

// Columns: Rayleigh, Mie, and what takes no phase (multiple scattering and night radiance).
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
  vec3 nightRadiance = mix(horizonTint, zenithTint, 1.0 - exp(-mu * 3.4)) * nightScale;
  if (ashfoxSolarDiskVis((ashfoxPlanet(0).y - ashfoxPlanet(0).x) * 1000.0, sunDirY) <= 0.0001) {
    return mat3(ashfoxVec3(0.0), ashfoxVec3(0.0), nightRadiance);
  }
  float r0 = ashfoxPlanet(0).x + 0.2;
  float tMax = ashfoxAtmoRayDist(r0, mu, ashfoxPlanet(0).y);
  vec3 betaR = ashfoxPlanet(1).xyz;
  float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  float betaMScat = ashfoxPlanet(2).x * mieScale;
  float betaMExt = ashfoxPlanet(2).y * mieScale;
  vec3 betaO = ashfoxPlanet(3).xyz;

  vec3 sumR = ashfoxVec3(0.0);
  vec3 sumM = ashfoxVec3(0.0);
  vec3 odView = ashfoxVec3(0.0);
  float muSun = clamp(sunDirY, -1.0, 1.0);
  float sunEl = asin(muSun);
  float refracEl = ashfoxPlanet(0).w * (1.0 - smoothstep(0.0, 0.25, sunEl));
  float sunRefracEl = sunEl + refracEl;
  float sinSunRefrac = sin(sunRefracEl);
  bool sunAlwaysVis = sunEl + ashfoxPlanet(0).w >= ashfoxPlanet(0).z;

  for (int i = 0; i < viewSamples; i++) {
    float s0 = float(i) / float(viewSamples);
    float s1 = float(i + 1) / float(viewSamples);
    float t0 = tMax * s0 * s0;
    float t1 = tMax * s1 * s1;
    float tMid = 0.5 * (t0 + t1);
    float ds = t1 - t0;

    float r = sqrt(max(r0 * r0 + 2.0 * r0 * tMid * mu + tMid * tMid, ashfoxPlanet(0).x * ashfoxPlanet(0).x));
    float alt = max(r - ashfoxPlanet(0).x, 0.0);
    float dR = exp(-alt / ashfoxPlanet(1).w) * ds;
    float dM = exp(-alt / ashfoxPlanet(2).z) * ds;
    float dO = max(0.0, 1.0 - abs(alt - ashfoxPlanet(3).w) / ashfoxPlanet(2).w) * ds;
    odView += vec3(dR, dM, dO);

    float sunVis = 1.0;
    float muSC = sinSunRefrac;
    if (!sunAlwaysVis) {
      float sinDip = clamp(sqrt(max(alt * (2.0 * ashfoxPlanet(0).x + alt), 0.0)) / r, 0.0, 1.0);
      float dip = asin(sinDip);
      sunVis = ashfoxSolarDiskVisFromDip(dip, sunEl);
      if (sunRefracEl < -dip) muSC = -sinDip;
    }
    if (sunVis > 0.0001) {
      vec3 odSun = ashfoxSunOpticalDepth(r, muSC, sunSamples);
      vec3 odTotal = odView + odSun;
      vec3 tau = betaR * odTotal.x + ashfoxVec3(betaMExt * odTotal.y) + betaO * odTotal.z;
      vec3 trans = exp(-min(tau, ashfoxVec3(40.0))) * sunVis;
      sumR += trans * dR;
      sumM += trans * dM;
    }
  }

  // Atmospheric scattering integrates top-of-atmosphere solar irradiance (sunLuma);
  // passing pre-reddened ground sunColor would double-attenuate blue wavelengths via odSun.
  float sunLuma = max(dot(sunColor, vec3(0.2126, 0.7152, 0.0722)), 0.0);
  vec3 rayleighSun = ashfoxVec3(sunLuma);
  vec3 rTerm = sumR * betaR * (18.0 * rayleighSun);
  vec3 mTerm = sumM * (betaMScat * 18.0 * sunColor);
  // 2nd-order isotropic Rayleigh multiple scattering derived from betaR and zenith-lit optical depth;
  // prevents low-elevation horizon rays from turning ochre/greenish-yellow when single-scatter blue extinguishes.
  vec3 odZ = ashfoxSunOpticalDepth(r0, max(sinSunRefrac, 0.25), sunSamples);
  float msGate = smoothstep(-0.08, 0.12, sunDirY);
  vec3 trZ = exp(-min(betaR * odZ.x * 0.3 + ashfoxVec3(betaMExt * odZ.y * 0.3), ashfoxVec3(40.0)));
  vec3 msTerm = (ashfoxVec3(1.0) - exp(-min(betaR * odView.x, ashfoxVec3(40.0))))
    * (betaR / max(max(betaR.r, betaR.g), max(betaR.b, 0.00000001))) * trZ * (sunLuma * (18.0 * 0.0596831 * 0.9 * 0.65) * msGate);
  // At low sun, use the authored horizon chromaticity as the view path
  // becomes opaque. Preserve the luminance of each scattering order.
  vec3 weights = vec3(0.2126, 0.7152, 0.0722);
  float horizonY = dot(horizonTint, weights);
  if (horizonY > 0.0) {
    vec3 tint = horizonTint / horizonY;
    float path = 1.0 - exp(-dot(betaR, weights) * odView.x - betaMExt * odView.y);
    float low = path * (1.0 - smoothstep(0.10, 0.38, sunDirY));
    rTerm = mix(rTerm, tint * dot(rTerm, weights), low);
    mTerm = mix(mTerm, tint * dot(mTerm, weights), low);
    msTerm = mix(msTerm, tint * dot(msTerm, weights), low);
  }
  return mat3(rTerm, mTerm, msTerm + nightRadiance);
}

// Stars are background radiance. Sampling them in cloud lighting or fog
// turns isolated points into streaks along the low-resolution integration rays.
vec3 ashfoxStars(vec3 dir, vec3 sunDir, vec3 zenith) {
  // Stereographic coordinates keep stars fixed to the celestial sphere. The
  // sky supplies their energy before cloud extinction and camera exposure.
  if (sunDir.y < -0.04 && dir.y > 0.0) {
    vec2 coord = dir.xz * (110.0 / (1.0 + dir.y));
    vec2 cell = floor(coord);
    vec3 seed = fract(cell.xyx * vec3(0.1031, 0.1030, 0.0973));
    seed += ashfoxVec3(dot(seed, seed.yzx + ashfoxVec3(33.33)));
    vec3 star = fract((seed.xxy + seed.yzz) * seed.zyx);
    float size = 0.045 / (1.0 + dir.y);
    float radius = length(fract(coord) - (star.xy * 0.8 + 0.1));
    float visible = smoothstep(0.04, 0.2, -sunDir.y) * smoothstep(0.0, 0.14, dir.y);
    float energy = dot(zenith, vec3(0.2126, 0.7152, 0.0722));
    return ashfoxVec3(energy * visible * max(0.0, star.z - 0.89) * 3400.0 * (1.0 - smoothstep(0.0, size, radius)));
  }
  return ashfoxVec3(0.0);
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

  return max(scatter, ashfoxVec3(0.0));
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
  vec3 odSun = ashfoxSunOpticalDepth(ashfoxPlanet(0).x + 0.2, muSun, sunSamples);
  float mieScale = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  vec3 tau = ashfoxPlanet(1).xyz * odSun.x + ashfoxVec3(ashfoxPlanet(2).y * mieScale * odSun.y) + ashfoxPlanet(3).xyz * odSun.z;
  vec3 trans = exp(-min(tau, ashfoxVec3(40.0)));
  return vec4(trans, ashfoxPlanet(2).x * mieScale * odSun.y);
}

vec3 ashfoxEvalSunDisc(vec3 dir, vec3 sunDir, vec3 sunColor, vec4 discTerms) {
  float sunVis = ashfoxSolarDiskVis(0.0, sunDir.y);
  float horizonVis = smoothstep(-0.004, 0.02, dir.y);
  float vis = sunVis * horizonVis;
  if (vis <= 0.0001) return ashfoxVec3(0.0);
  float cosTheta = clamp(dot(dir, sunDir), -1.0, 1.0);
  vec3 discTrans = mix(ashfoxVec3(1.0), discTerms.rgb, 0.55);
  // Soft display footprint in squared angular radii, normalized to conserve lux.
  float radius2 = ashfoxPlanet(0).z * ashfoxPlanet(0).z;
  float outerCos = 1.0 - 30.007 * radius2;
  float innerCos = 1.0 - 8.31 * radius2;
  float disc = smoothstep(outerCos, innerCos, cosTheta);
  float mieExcess = max(ashfoxMiePhase(cosTheta, 0.94) - ashfoxMiePhase(cosTheta, 0.78), 0.0);
  // The smoothed disc integrates to 2π times one minus its midpoint cosine.
  // Direct normal illuminance is already measured at the receiver.
  float omega = 6.2831853 * (1.0 - 0.5 * (outerCos + innerCos));
  return sunColor * (ashfoxVec3(disc / omega) + discTrans * (mieExcess * discTerms.a)) * vis;
}
