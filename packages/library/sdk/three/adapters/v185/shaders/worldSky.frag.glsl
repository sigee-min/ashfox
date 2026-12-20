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
// Fast 3-octave value noise for procedural tiered cloud layers.
float ashfoxCloudFbm3(vec2 p) {
  float s = 0.55 * ashfoxValueNoise(p);
  vec2 q = vec2(0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y) * 2.04 + vec2(13.7, 7.3);
  s += 0.30 * ashfoxValueNoise(q);
  q = vec2(0.8 * q.x - 0.6 * q.y, 0.6 * q.x + 0.8 * q.y) * 2.03 + vec2(5.1, 19.4);
  s += 0.15 * ashfoxValueNoise(q);
  return s;
}

// Evaluates 1..3 procedural cloud layers with optical density, contrast, and sun attenuation.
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
  if (dir.y <= 0.01 || coverage <= 0.001 || optDensity <= 0.001 || layerCount <= 0) {
    return vec4(0.0, 0.0, 0.0, 0.0);
  }
  float altScale = clamp(altitude, 60.0, 1200.0) / 220.0;
  float skyLum = clamp(dot(skyHorizon, vec3(0.2126, 0.7152, 0.0722)) * 2.5, 0.0, 1.0);
  float cloudDay = smoothstep(0.04, 0.42, skyLum);
  float sdRaw = clamp(dot(dir, sunDir), -1.0, 1.0);
  float sd = max(sdRaw, 0.0);
  float forward = pow(sd, 6.0) * 0.72 + ashfoxMiePhase(sdRaw, 0.80) * 0.28;
  float kContrast = max(contrast, 0.0);
  vec3 dayTop = mix(vec3(1.0, 0.99, 0.96), sunColor * 1.18, 0.34) * (1.0 + forward);
  vec3 cloudTop = mix(mix(skyHorizon * 1.18, skyZenith * 1.35, 0.45), dayTop, cloudDay);
  vec3 dayShade = mix(vec3(0.16, 0.22, 0.34), skyZenith * 0.82, 0.38) * 0.56;
  vec3 cloudShade = mix(skyZenith * 0.42, dayShade, cloudDay);
  // Storm-deck darkening scales smoothly with optical density via Beer-Lambert attenuation.
  float stormAtten = exp(-max(optDensity - 1.0, 0.0) * 0.48 * coverage);
  cloudTop *= mix(0.62, 1.0, stormAtten);
  cloudShade *= mix(0.36, 1.0, stormAtten);

  vec3 accCol = vec3(0.0);
  float accAlpha = 0.0;

  if (layerCount >= 3) {
    vec2 uv2 = (dir.xz / (dir.y + 0.10)) * vec2(1.45, 0.55) / (altScale * 2.8) + vec2(time * 0.024, time * 0.007) + vec2(-5.3, 4.1);
    float n2 = ashfoxCloudFbm3(uv2);
    float thr2 = 0.72 - coverage * 0.30;
    float d2 = smoothstep(thr2, thr2 + 0.18, n2);
    float a2 = 1.0 - exp(-d2 * optDensity * 0.52);
    vec3 c2 = mix(cloudTop * 1.02, skyHorizon * 1.05, 0.25);
    accCol = c2 * a2;
    accAlpha = a2;
  }

  if (layerCount >= 2) {
    vec2 uv1 = (dir.xz / (dir.y + 0.13)) * (0.72 / (altScale * 1.65)) + vec2(time * 0.015, time * 0.0055) + vec2(3.7, -2.1);
    float n1 = ashfoxCloudFbm3(uv1);
    float thr1 = 0.69 - coverage * 0.36;
    float d1 = smoothstep(thr1, thr1 + 0.16, n1);
    float a1 = 1.0 - exp(-d1 * optDensity * 1.02);
    float s1 = clamp(smoothstep(0.38, 0.74, n1) * (0.72 + 0.42 * kContrast), 0.0, 1.0);
    vec3 c1 = mix(cloudTop * 0.98, cloudShade * 1.04, s1);
    accCol = mix(accCol, c1, a1);
    accAlpha = a1 + accAlpha * (1.0 - a1);
  }

  vec2 uv0 = (dir.xz / (dir.y + 0.16)) * (0.42 / altScale) + vec2(time * 0.009, time * 0.0035);
  float n0 = ashfoxCloudFbm3(uv0);
  float n0Sun = ashfoxCloudFbm3(uv0 + sunDir.xz * 0.085);
  float thr0 = 0.66 - coverage * 0.42;
  float d0 = smoothstep(thr0, thr0 + 0.14, n0);
  float a0 = 1.0 - exp(-d0 * optDensity * 1.65);
  float selfShadow = smoothstep(-0.14, 0.14, n0Sun - n0);
  float underShade = smoothstep(0.32, 0.76, n0);
  float shadeT = clamp(selfShadow * 0.64 + underShade * 0.36, 0.0, 1.0);
  float beer = exp(-shadeT * optDensity * 1.55);
  float powder = 1.0 - exp(-d0 * optDensity * 2.6);
  float litWeight = clamp(0.5 + (mix(beer, beer * (0.68 + 0.66 * powder), sd) - 0.5) * kContrast, 0.0, 1.0);
  vec3 c0 = mix(cloudShade, cloudTop, litWeight);
  accCol = mix(accCol, c0, a0);
  accAlpha = a0 + accAlpha * (1.0 - a0);

  float fade = smoothstep(0.015, 0.12, dir.y) * 0.95;
  return vec4(accCol * fade, clamp(accAlpha * fade, 0.0, 0.98));
}

// Physical solar disc and focused forward Mie aureole for backlit daylight glare.
vec3 ashfoxEvalSunDisc(vec3 dir, vec3 sunDir, vec3 sunColor) {
  float sd = max(dot(dir, sunDir), 0.0);
  float vis = smoothstep(-0.02, 0.04, sunDir.y);
  float disc = smoothstep(0.9990, 0.99968, sd) * vis;
  float lowBoost = 1.0 + 0.7 * (1.0 - clamp(sunDir.y, 0.0, 1.0));
  float aureole =
    (pow(sd, 140.0) * 4.5 + pow(sd, 32.0) * 0.72 + pow(sd, 9.0) * 0.08) * lowBoost;
  return sunColor * (disc * 28.0 + aureole * vis);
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
