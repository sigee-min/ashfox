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
  vec3 nightBase = mix(vec3(0.008, 0.011, 0.022), vec3(0.003, 0.005, 0.013), 1.0 - exp(-mu * 3.2));
  vec3 nightGrad = mix(horizonTint, zenithTint, 1.0 - exp(-mu * 3.8));
  vec3 nightFloor = (nightBase + nightGrad * 0.065) * nightScale;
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
// Smooth 3D lattice noise with rotated slice offsets to avoid horizontal strata banding.
float ashfoxValueNoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * (3.0 - 2.0 * f);
  vec2 s0 = vec2(i.y * 37.2, i.y * 17.9);
  vec2 s1 = vec2((i.y + 1.0) * 37.2, (i.y + 1.0) * 17.9);
  float n0 = ashfoxValueNoise(p.xz + s0);
  float n1 = ashfoxValueNoise(p.xz + s1);
  return mix(n0, n1, u.y);
}

float ashfoxCloudFbm3D(vec3 p) {
  mat2 rot = mat2(0.80, -0.60, 0.60, 0.80);
  float s = 0.52 * ashfoxValueNoise3(p);
  vec3 q = vec3(rot * p.xz * 2.03, p.y * 1.92) + vec3(13.7, 5.3, 7.1);
  s += 0.30 * ashfoxValueNoise3(q.xzy);
  q = vec3(rot * q.xz * 2.11, q.y * 2.05) + vec3(5.1, 11.4, 19.3);
  s += 0.18 * ashfoxValueNoise3(q.xzy);
  return s;
}

// Height-shaped 3D volumetric density inside normalized slab height h01 in [0, 1].
float ashfoxSampleCloudDensity(vec3 p, float h01, float coverage, float optDensity) {
  float baseShape = smoothstep(0.0, 0.18, h01) * (1.0 - smoothstep(0.54, 1.0, h01));
  float dome = smoothstep(0.14, 0.48, h01) * (1.0 - smoothstep(0.72, 1.0, h01));
  float shape = mix(baseShape, max(baseShape, dome * 0.78), coverage);
  if (shape <= 0.002) return 0.0;
  float n = ashfoxCloudFbm3D(p);
  float erode = ashfoxValueNoise(p.xz * 2.9 + vec2(p.y * 3.1, -p.y * 2.4)) * 0.18;
  float raw = n - erode * (1.0 - shape);
  float thr = mix(0.64, 0.28, clamp(coverage, 0.0, 1.0));
  return clamp((raw - thr) * 3.1, 0.0, 1.0) * shape * optDensity;
}

// Bounded 3D volumetric cloud ray-march with solar transmittance, silver-lining forward scatter,
// bright storm breaks, and shaded undersides.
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
  float optDensity = max(density, 0.0);
  if (dir.y <= 0.012 || coverage <= 0.001 || optDensity <= 0.001 || layerCount <= 0) {
    return vec4(0.0);
  }
  int steps = layerCount >= 3 ? 16 : (layerCount >= 2 ? 12 : 8);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  float slabThick = mix(125.0, 230.0, clamp(coverage, 0.0, 1.0));
  float viewElev = max(dir.y, 0.085);
  float tStart = baseAlt / viewElev;
  float tEnd = (baseAlt + slabThick) / viewElev;
  float marchLen = min(tEnd - tStart, 540.0);
  float stepLen = marchLen / float(steps);
  float jitter = ashfoxHash21(dir.xz * 719.3 + dir.y * 313.7 + fract(time * 0.01));
  float skyLum = clamp(dot(skyHorizon, vec3(0.2126, 0.7152, 0.0722)) * 2.6, 0.0, 1.0);
  float cloudDay = smoothstep(0.04, 0.42, skyLum);
  float sdRaw = clamp(dot(dir, sunDir), -1.0, 1.0);
  float phaseFwd = ashfoxMiePhase(sdRaw, 0.72);
  float phaseBack = ashfoxMiePhase(sdRaw, -0.30);
  float phase = mix(phaseBack, phaseFwd, 0.72) * 1.45 + 0.58;
  float kContrast = max(contrast, 0.0);
  float stormDeck = smoothstep(0.62, 0.96, coverage);

  vec3 dayLit = mix(vec3(1.06, 1.04, 1.00), sunColor * 1.32, 0.36);
  vec3 nightBreak = mix(skyHorizon * 2.4, vec3(0.22, 0.27, 0.38), 0.55);
  vec3 litColor = mix(nightBreak, dayLit, cloudDay);
  vec3 dayShade = mix(vec3(0.15, 0.19, 0.27), skyZenith * 0.68, 0.34);
  vec3 nightShade = mix(vec3(0.010, 0.015, 0.028), skyZenith * 0.34, 0.42);
  vec3 shadeColor = mix(nightShade, dayShade, cloudDay) * mix(1.0, 0.48, stormDeck);

  vec3 lightDir = sunDir.y > 0.05 ? normalize(sunDir) : normalize(vec3(sunDir.x * 0.35, 0.78, sunDir.z * 0.35));
  vec3 wind = vec3(time * 0.018, 0.0, time * 0.007);
  float invScale = 1.0 / (slabThick * 1.45);

  float trans = 1.0;
  vec3 scatter = vec3(0.0);
  float sigma = 0.0185 * (1.0 + stormDeck * 0.40);
  for (int i = 0; i < 16; i++) {
    if (i >= steps || trans < 0.03) break;
    float t = tStart + (float(i) + jitter) * stepLen;
    vec3 worldP = dir * t;
    float h01 = clamp((worldP.y - baseAlt) / slabThick, 0.0, 1.0);
    vec3 sampleP = worldP * invScale + wind;
    float d = ashfoxSampleCloudDensity(sampleP, h01, coverage, optDensity);
    if (d <= 0.002) continue;

    float odLight = 0.0;
    for (int l = 1; l <= 2; l++) {
      float lt = float(l) * (slabThick * 0.26);
      vec3 lp = worldP + lightDir * lt;
      float lh = clamp((lp.y - baseAlt) / slabThick, 0.0, 1.0);
      odLight += ashfoxSampleCloudDensity(lp * invScale + wind, lh, coverage, optDensity);
    }
    float beer = exp(-odLight * (1.75 + 0.50 * kContrast));
    float powder = 1.0 - exp(-d * 2.8);
    float lightEnergy = clamp(beer * mix(0.65, 1.42, powder) * phase, 0.0, 2.4);
    float heightLit = mix(0.36, 1.22, smoothstep(0.06, 0.86, h01));
    float mixLit = clamp(lightEnergy * heightLit, 0.0, 1.0);
    vec3 sampleCol = mix(shadeColor, litColor * (0.90 + 0.60 * lightEnergy), mixLit);
    // Luminous glowing breaks in storm decks (ref1 high-contrast overcast drama).
    float breakGlow = (1.0 - smoothstep(0.10, 0.52, d / max(optDensity, 0.01))) * beer * stormDeck;
    sampleCol += litColor * breakGlow * mix(0.28, 0.72, cloudDay);

    float stepAlpha = 1.0 - exp(-d * stepLen * sigma);
    scatter += trans * sampleCol * stepAlpha;
    trans *= (1.0 - stepAlpha);
  }

  float horizonFade = smoothstep(0.02, 0.16, dir.y);
  float alpha = clamp((1.0 - trans) * horizonFade, 0.0, 0.98);
  return vec4(scatter * horizonFade, alpha);
}

// Physical solar disc and wide atmospheric forward Mie aureole for backlit daylight glare.
vec3 ashfoxEvalSunDisc(vec3 dir, vec3 sunDir, vec3 sunColor) {
  float sd = max(dot(dir, sunDir), 0.0);
  float vis = smoothstep(-0.02, 0.04, sunDir.y);
  float disc = smoothstep(0.9989, 0.99965, sd) * vis;
  float lowBoost = 1.0 + 0.95 * (1.0 - clamp(sunDir.y, 0.0, 1.0));
  float aureole =
    (pow(sd, 120.0) * 5.8 + pow(sd, 24.0) * 1.15 + pow(sd, 6.0) * 0.16) * lowBoost;
  return sunColor * (disc * 34.0 + aureole * vis);
}

void main() {
#ifdef ASHFOX_SKY_LUT_BAKE
  vec2 lutUv = gl_FragCoord.xy / vec2(128.0, 64.0);
  float phi = (lutUv.x - 0.5) * 6.283185307179586;
  float theta = (lutUv.y - 0.5) * 3.141592653589793;
  float cosT = cos(theta);
  vec3 lutDir = normalize(vec3(cosT * cos(phi), sin(theta), cosT * sin(phi)));
  vec3 baked = ashfoxEvalPhysicalSky(lutDir, uSunDir, uSunColor, uZenith, uHorizon, uMieHalo, uAlpenglow);
  gl_FragColor = vec4(baked, 1.0);
#else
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
  float effCover = mix(uCloudCover, max(uCloudCover, 0.88), storm);
  float effDensity = max(uCloudDensity, 0.0) * (1.0 + storm * 0.95);
  float effContrast = max(uCloudContrast, 0.0) * (1.0 + storm * 0.45);
  vec4 cloud = ashfoxEvalCloudLayers(uCloudLayers, dir, uSunDir, uSunColor, uHorizon, uZenith, effCover, effDensity, effContrast, uCloudAltitude, uTime);

  vec3 col = mix(scatter, mix(uHaze * mix(0.11, 1.0, smoothstep(-0.12, 0.06, uSunDir.y)), uGround, 0.45), 1.0 - smoothstep(-0.18, 0.0, h));
  col = col * (1.0 - cloud.a) + cloud.rgb;

  float sunTrans = exp(-cloud.a * effDensity * 2.1);
  col += ashfoxEvalSunDisc(dir, uSunDir, uSunColor) * sunTrans;
  float skyLuma = clamp(dot(col, vec3(0.2126, 0.7152, 0.0722)), 0.0, 1.0);
  col *= mix(uGradeCool, uGradeWarm, skyLuma);
  if (uRainHaze > 0.001) {
    float hazeLuma = dot(uHaze, vec3(0.2126, 0.7152, 0.0722));
    float dayHaze = smoothstep(-0.12, 0.06, uSunDir.y);
    vec3 mistCol = mix(uHaze, vec3(hazeLuma), 0.55) * mix(0.09, mix(1.08, 0.72, storm), dayHaze);
    float band = exp(-max(h, 0.0) * 4.5);
    col = mix(col, mistCol, clamp(uRainHaze * 0.54 * band, 0.0, 0.68));
  }
  if (uAshfoxUnderwater > 0.001) {
    col = mix(col, uAshfoxUnderwaterTint * 1.35, clamp(uAshfoxUnderwater * 0.92, 0.0, 0.92));
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
#endif
}
