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
  vec3 nightBase = mix(vec3(0.0070, 0.0110, 0.0220), vec3(0.0022, 0.0040, 0.0100), 1.0 - exp(-mu * 2.8));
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

  // High-altitude Rayleigh scatter uses neutral solar luminance so low-sun horizons stay warm
  // while the upper sky remains cobalt blue.
  float sunLuma = max(dot(sunColor, vec3(0.2126, 0.7152, 0.0722)), 0.0001);
  vec3 rayleighSun = mix(sunColor, vec3(sunLuma), 0.85 * smoothstep(-0.02, 0.24, sunDir.y));
  vec3 rTerm = sumR * betaR * (18.0 * rayleighSun * sunLift);
  vec3 mTerm = sumM * (betaMScat * 18.0 * sunColor * sunLift);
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
// World-space 3D Perlin-Worley density and shell helpers are injected from cloudDensity.glsl.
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
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, 0.0);
  float cov = layer.x;
  float stormDeck = smoothstep(0.66, 0.96, cov);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  float slabThick = layer.w;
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
  float kContrast = layer.z;

  vec3 sunLit = mix(vec3(1.24, 1.26, 1.28), sunColor * 1.48, 0.25);
  float horLum = dot(skyHorizon, vec3(0.2126, 0.7152, 0.0722));
  vec3 stormLit = vec3(mix(max(horLum * 0.9, 0.44), 0.92, cloudDay));
  vec3 nightRim = mix(skyHorizon * 0.85, vec3(max(horLum * 0.75, 0.30)), 0.65);
  vec3 litColor = mix(mix(nightRim, sunLit, cloudDay), stormLit, stormDeck * 0.82);
  vec3 dayBase = mix(vec3(0.16, 0.22, 0.34), skyZenith * 0.56, 0.50);
  vec3 nightBase = mix(vec3(0.010, 0.012, 0.016), skyZenith * 0.14, 0.25);
  vec3 graphiteBase = vec3(mix(0.022, 0.095, cloudDay));
  vec3 ambBase = mix(mix(nightBase, dayBase, cloudDay), graphiteBase, stormDeck * 0.86) * mix(1.0, 0.70, stormDeck);

  vec3 lightDir = sunDir.y > 0.04 ? normalize(sunDir) : normalize(vec3(sunDir.x * 0.35, 0.80, sunDir.z * 0.35));
  // Shared world-anchored scale and wind advection matching terrain, water, and shafts.
  float invScale = ashfoxCloudInvScale(slabThick);
  vec3 windOffset = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  float sigma = mix(0.048, 0.062, stormDeck);
  float beerK = 1.75 + 0.72 * kContrast;

  float trans = 1.0;
  vec3 scatter = vec3(0.0);
  for (int i = 0; i < 32; i++) {
    if (i >= steps || trans < 0.02) break;
    float t = span.x + (float(i) + jitterSeed) * stepLen;
    vec3 worldP = camPos + dir * t;
    float rDist = ashfoxCloudRadius(worldP);
    float h01 = clamp((rDist - baseAlt) / slabThick, 0.0, 1.0);
    vec3 sampleP = worldP * invScale + windOffset;
    float d = ashfoxSampleCloudDensity(sampleP, h01, cov, optDensity, stormDeck, distScale > 0.05);
    if (d <= 0.002) continue;

    float odLight = 0.0;
    float lDist = slabThick * 0.14;
    for (int l = 0; l < 4; l++) {
      if (l >= lSteps) break;
      vec3 lp = worldP + lightDir * lDist;
      float lr = ashfoxCloudRadius(lp);
      float lh = clamp((lr - baseAlt) / slabThick, 0.0, 1.0);
      odLight += ashfoxSampleCloudDensity(lp * invScale + windOffset, lh, cov, optDensity, stormDeck, false) * (lDist * 0.012);
      lDist *= 1.85;
    }
    // Beer-Powder + bounded 2-octave multiple scattering with isotropic cloud bounce so sunlit
    // cumulus stay crisp white from all viewing angles while optical bases remain sculpted.
    float powder = 1.0 - exp(-odLight * 2.2 * beerK);
    float ms0 = exp(-odLight * beerK) * phase0 * 1.18;
    float ms1 = exp(-odLight * beerK * 0.38) * (0.46 * phase1 + 0.58);
    float directEnergy = clamp((ms0 + ms1) * mix(0.42, 1.52, powder), 0.0, 3.0);
    float silverRim = pow(max(cosTheta, 0.0), 6.0) * exp(-odLight * 0.75) * (1.0 - smoothstep(0.18, 0.78, d / max(optDensity, 0.01)));
    float heightAmb = mix(0.32, 1.16, smoothstep(0.06, 0.86, h01));
    float litWeight = clamp(directEnergy * (0.58 + 0.42 * heightAmb), 0.0, 1.0);
    vec3 sampleCol = mix(ambBase * heightAmb, litColor * (0.78 + 0.68 * directEnergy), litWeight);
    sampleCol += litColor * silverRim * mix(0.32, 1.15, cloudDay);
    // Crisp storm breaks so overcast decks retain silver sky contrast instead of flat midgray.
    float breakGlow = (1.0 - smoothstep(0.08, 0.42, d / max(optDensity, 0.01))) * exp(-odLight * 0.9) * stormDeck;
    sampleCol += litColor * breakGlow * mix(0.58, 0.62, cloudDay);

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
  float nightStorm = storm * (1.0 - dayHaze);
  if (nightStorm > 0.001) {
    // Overcast storm clouds scatter moonlight/skyglow behind cloud breaks instead of pure black voids.
    vec3 stormSkyGlow = mix(vec3(0.085, 0.088, 0.095), vec3(0.16, 0.165, 0.178), smoothstep(0.0, 0.45, max(h, 0.0)));
    scatter = mix(scatter, max(scatter, stormSkyGlow), nightStorm * 0.9);
  }
  vec4 layer = ashfoxCloudLayerState(uCloudCover, uCloudDensity, uCloudContrast, storm);
  float effCover = layer.x;
  float effDensity = layer.y;
  float effContrast = layer.z;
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
