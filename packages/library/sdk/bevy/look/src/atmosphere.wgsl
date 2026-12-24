// Canonical Ashfox physical sky radiance & 3D volumetric cloud shader (WGSL).
// Pure math blocks are generated from packages/library/sdk/shader-core/ by `npm run check:sdk-parity`.

const ASHFOX_CLOUD_WIND_DIR: vec2<f32> = vec2<f32>(0.9207, 0.3902);
const ASHFOX_CLOUD_WIND_SPEED: f32 = 7.5;

// @ashfox:generated-start cloudDensity
// Generated from packages/library/sdk/shader-core/cloudDensity.core.glsl (wgsl); do not edit.
fn ashfoxCloudRemap(val: f32, lo: f32, hi: f32, newLo: f32, newHi: f32) -> f32 {
  return newLo + (val - lo) * (newHi - newLo) / max(hi - lo, 0.0001);
}

// Canonical extinction coefficient (m^-1 per unit density) shared across view, light, and shadow queries.
fn ashfoxCloudExtinctionSigma(stormDeck: f32) -> f32 {
  return mix(0.044, 0.062, clamp(stormDeck, 0.0, 1.0));
}

// Canonical Beer-Lambert contrast multiplier shared across view, light, and shadow queries.
fn ashfoxCloudBeerK(contrast: f32) -> f32 {
  return 0.72 + 0.44 * max(contrast, 0.0);
}

// Effective extinction (m^-1 per unit density) combining storm deck and authored contrast once.
fn ashfoxCloudEffectiveSigma(stormDeck: f32, contrast: f32) -> f32 {
  return ashfoxCloudExtinctionSigma(stormDeck) * ashfoxCloudBeerK(contrast);
}

// The two noises, read from the cloud field (spec/cloudField.ts). Each engine supplies
// ashfoxCloudFieldTexel: its stored texel at normalized coordinates, repeating, linear, no mips.
fn ashfoxPerlin3(p: vec3<f32>) -> f32 {
  return ashfoxCloudFieldTexel(p / 16.0).x * 1.5 - 0.25;
}

// Rotated 3-octave 3D gradient Perlin FBM with exact analytical early-outs
// (ashfoxPerlin3 max = 1.25 -> octaves 1+2 <= 0.575, octave 2 <= 0.20); returns -1.0 on skip.
fn ashfoxPerlinFbm3(p: vec3<f32>, sNeed: f32) -> f32 {
  let rot: mat3x3<f32> = mat3x3<f32>(
    0.00, 0.80, 0.60,
    -0.80, 0.36, -0.48,
    -0.60, -0.48, 0.64
  );
  var s: f32 = 0.0;
  var q: vec3<f32> = p;
  for (var o: i32 = 0; o < 3; o += 1) {
    var w: f32 = select(select(0.16, 0.30, o == 1), 0.54, o == 0);
    s += w * ashfoxPerlin3(q);
    if (o < 2 && s + select(0.20, 0.575, o == 0) <= sNeed) { return -1.0; }
    if (o < 2) {
      q = rot * q * 2.08 + select(vec3<f32>(7.1, 13.4, 3.9), vec3<f32>(11.3, 5.7, 17.1), o == 0);
    }
  }
  return clamp((s - 0.28) / 0.44, 0.0, 1.0);
}

// 1 - F1 cell noise.
fn ashfoxWorley3(p: vec3<f32>) -> f32 {
  return ashfoxCloudFieldTexel(p / 16.0).y;
}

// The noise threshold at which the layer holds cloud over the share cov of the sky, measured on
// the field; linear between the points and continued straight outside.
fn ashfoxCloudCoverThreshold(cov: f32) -> f32 {
  if (cov < 0.20) { return mix(0.643, 0.575, (cov - 0.10) / 0.10); }
  if (cov < 0.32) { return mix(0.575, 0.521, (cov - 0.20) / 0.12); }
  if (cov < 0.44) { return mix(0.521, 0.476, (cov - 0.32) / 0.12); }
  if (cov < 0.55) { return mix(0.476, 0.436, (cov - 0.44) / 0.11); }
  if (cov < 0.65) { return mix(0.436, 0.399, (cov - 0.55) / 0.10); }
  if (cov < 0.75) { return mix(0.399, 0.369, (cov - 0.65) / 0.10); }
  if (cov < 0.84) { return mix(0.369, 0.346, (cov - 0.75) / 0.09); }
  if (cov < 0.92) { return mix(0.346, 0.306, (cov - 0.84) / 0.08); }
  return mix(0.306, 0.242, (cov - 0.92) / 0.05);
}

// Altitude shaping: flat condensation base, rounded cumulus turrets, deeper stratocumulus under storm cover.
fn ashfoxCloudHeightProfile(h01: f32, coverage: f32, stormDeck: f32) -> f32 {
  var baseIn: f32 = smoothstep(0.0, mix(0.14, 0.07, stormDeck), h01);
  var cumulusOut: f32 = 1.0 - smoothstep(mix(0.36, 0.72, coverage), mix(0.84, 1.0, coverage), h01);
  var anvilOut: f32 = 1.0 - smoothstep(0.74, 1.0, h01);
  return baseIn * mix(cumulusOut, anvilOut, stormDeck * 0.72);
}

// Single canonical world-anchored 3D convection field shared by sky view, light, and shadow marches.
// Uses exact analytical early-outs (ashfoxPerlin3 max = 1.25 -> octaves 1+2 <= 0.575, octave 2 <= 0.20,
// and shape <= perlin before macro Worley) so empty samples exit with zero density or shadow delta.
fn ashfoxSampleCloudDensity(p: vec3<f32>, h01: f32, coverage: f32, optDensity: f32, stormDeck: f32, detailWeight: f32) -> f32 {
  var profile: f32 = ashfoxCloudHeightProfile(h01, coverage, stormDeck);
  if (profile <= 0.002) { return 0.0; }
  // Turned once, so that no lattice direction of the field lines up with the world.
  var ps: vec3<f32> = mat3x3<f32>(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64) * (p * vec3<f32>(1.0, 0.80, 1.0));
  var covLo: f32 = ashfoxCloudCoverThreshold(clamp(coverage, 0.0, 1.0));
  var profScale: f32 = 0.58 + 0.42 * profile;
  var sNeedLocal: f32 = 0.28 + 0.44 * (covLo / profScale);
  var perlin: f32 = ashfoxPerlinFbm3(ps, sNeedLocal);
  if (perlin < 0.0 || perlin * profScale <= covLo) { return 0.0; }
  // Carve crevices out of the connected Perlin convection field instead of adding round Worley spheres.
  var worleyMacro: f32 = ashfoxWorley3(ps * 1.48 + vec3<f32>(3.1, -1.7, 5.4));
  var carveMacro: f32 = (1.0 - worleyMacro) * mix(0.36, 0.28, stormDeck);
  var shape: f32 = clamp(ashfoxCloudRemap(perlin, carveMacro, 1.0, 0.0, 1.0), 0.0, 1.0);
  var baseD: f32 = clamp(ashfoxCloudRemap(shape * profScale, covLo, 1.0, 0.0, 1.0), 0.0, 1.0);
  baseD *= smoothstep(0.0, 0.14, profile);
  if (baseD <= 0.002) { return 0.0; }
  // Dense cores stay solid; open sky already returned early; only the boundary shell erodes. Erosion
  // fades out toward the edge, so the density rises from zero there without a jump.
  var edgeBand: f32 = (1.0 - smoothstep(0.16, 0.84, baseD)) * smoothstep(0.0, 0.16, baseD);
  var effDetail: f32 = clamp(detailWeight, 0.0, 1.0) * edgeBand;
  if (effDetail > 0.01) {
    var warp: f32 = ashfoxPerlin3(ps * 2.3 + vec3<f32>(9.4, -3.1, 1.8));
    var ep: vec3<f32> = ps * 3.15 + vec3<f32>(-4.2, 2.6, 8.7) + (warp - 0.5) * 0.62;
    var wFine: f32 = ashfoxWorley3(ep);
    // Gate higher-frequency wisps strictly by remaining detail budget to satisfy raymarch Nyquist.
    var fineMix: f32 = 0.36 * smoothstep(0.28, 0.88, detailWeight);
    var pFine: f32 = 0.5;
    if (fineMix > 0.005) {
      pFine = ashfoxPerlin3(ps * 5.1 + vec3<f32>(-2.7, 5.1, -6.3) + (warp - 0.5) * 0.42);
    }
    var erodeField: f32 = clamp(mix(wFine, pFine, fineMix), 0.0, 1.0);
    var heightErode: f32 = mix(0.64, 1.0, smoothstep(0.0, 0.34, h01));
    // Zero-mean symmetric carving preserves macro coverage across view, light, shadow, and horizon detailWeight.
    var erodeSub: f32 = (0.5 - erodeField) * mix(0.68, 0.50, stormDeck) * heightErode * effDetail;
    baseD = clamp(ashfoxCloudRemap(baseD, erodeSub, 1.0, 0.0, 1.0), 0.0, 1.0);
  }
  return baseD * optDensity;
}

// Camera-relative spherical shell altitude matching ashfoxCloudShellSpan everywhere in the world.
fn ashfoxCloudShellAlt(worldP: vec3<f32>, camPos: vec3<f32>) -> f32 {
  return length(vec3<f32>(worldP.x - camPos.x, worldP.y + 18000.0, worldP.z - camPos.z)) - 18000.0;
}

// Analytic concentric spherical-shell intersection [tEnter, tExit] eliminating flat 2D horizon rings.
fn ashfoxCloudShellSpan(dirY: f32, camY: f32, baseAlt: f32, slabThick: f32) -> vec2<f32> {
  var rPlanet: f32 = 18000.0;
  var rOrigin: f32 = rPlanet + clamp(camY, 0.0, baseAlt * 0.85);
  var rInner: f32 = rPlanet + baseAlt;
  var rOuter: f32 = rInner + slabThick;
  var mu: f32 = clamp(dirY, -1.0, 1.0);
  var tInner: f32 = -rOrigin * mu + sqrt(max(rOrigin * rOrigin * (mu * mu - 1.0) + rInner * rInner, 0.0));
  var tOuter: f32 = -rOrigin * mu + sqrt(max(rOrigin * rOrigin * (mu * mu - 1.0) + rOuter * rOuter, 0.0));
  var tEnter: f32 = max(0.0, tInner);
  var tExit: f32 = max(tEnter, min(tOuter, tEnter + 1800.0));
  return vec2<f32>(tEnter, tExit);
}

// The droplets of a cloud: asymmetry of their scattering, taken as lossless.
const ASHFOX_CLOUD_ASYMMETRY: f32 = 0.85;

// Light left at optical depth t of a column of depth a, by conservative two-stream transfer. At
// t = a it is all that passes the column: the light on the ground under it.
fn ashfoxCloudDiffuse(t: f32, a: f32) -> f32 {
  var back: f32 = 1.0 - ASHFOX_CLOUD_ASYMMETRY;
  return (1.0 + 1.5 * back * (a - t)) / (1.0 + 0.75 * back * a);
}

// Shared effective cloud deck parameters: (effCover, effDensity, effContrast, slabThickM).
fn ashfoxCloudLayerState(coverage: f32, density: f32, contrast: f32, storm: f32) -> vec4<f32> {
  var s: f32 = clamp(storm, 0.0, 1.0);
  var cov0: f32 = clamp(coverage, 0.0, 1.0);
  var effCover: f32 = mix(cov0, max(cov0, 0.88), s);
  var effDensity: f32 = max(density, 0.0) * (1.0 + s * 0.45);
  var effContrast: f32 = max(contrast, 0.0) * (1.0 + s * 0.55);
  var slabThick: f32 = mix(145.0, 290.0, effCover);
  return vec4<f32>(effCover, effDensity, effContrast, slabThick);
}

// Shared horizontal cloud-lobe scale so sky puffs and land/water shadows align at world scale.
fn ashfoxCloudInvScale(slabThick: f32) -> f32 {
  return 1.0 / max(slabThick * 1.05, 160.0);
}

// Shared world-anchored wind advection offset used identically by sky, terrain, water, and shafts.
fn ashfoxCloudWindOffset(time: f32, windDir: vec2<f32>, windSpeed: f32, slabThick: f32) -> vec3<f32> {
  var invScale: f32 = ashfoxCloudInvScale(slabThick);
  var wDir: vec2<f32> = vec2<f32>(0.9207, 0.3902);
  if (length(windDir) > 0.001) {
    wDir = normalize(windDir);
  }
  return vec3<f32>(wDir.x, 0.06, wDir.y) * (time * max(windSpeed, 0.0) * invScale);
}

// Indirect overcast hemisphere blend factor (NOT used for direct sun visibility).
fn ashfoxCloudOvercastFactor(coverage: f32, density: f32, contrast: f32) -> f32 {
  var cov: f32 = clamp(coverage, 0.0, 1.0);
  var dens: f32 = max(density, 0.0);
  if (cov <= 0.001 || dens <= 0.001) { return 0.0; }
  var covWeight: f32 = smoothstep(0.35, 0.90, cov);
  if (covWeight <= 0.0) { return 0.0; }
  var beerK: f32 = 1.75 + 0.72 * max(contrast, 0.0);
  return clamp(1.0 - exp(-covWeight * dens * beerK), 0.0, 1.0);
}

// Integrates solar optical depth through the exact same world-space 3D cloud volume as the sky.
fn ashfoxCloudOpticalDepth(worldPos: vec3<f32>, sunDir: vec3<f32>, altitude: f32, coverage: f32, density: f32, contrast: f32, storm: f32, time: f32, windDir: vec2<f32>, windSpeed: f32, lightSteps: i32) -> f32 {
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001 || lightSteps <= 0) {
    return 0.0;
  }
  var layer: vec4<f32> = ashfoxCloudLayerState(coverage, density, contrast, storm);
  var effCover: f32 = layer.x;
  var effDensity: f32 = layer.y;
  var slabThick: f32 = layer.w;
  var baseAlt: f32 = clamp(altitude, 90.0, 900.0);
  if (worldPos.y >= baseAlt + slabThick) { return 0.0; }
  var stormDeck: f32 = smoothstep(0.66, 0.96, effCover);
  var sy: f32 = max(sunDir.y, 0.08);
  var rayDir: vec3<f32> = vec3<f32>(sunDir.x, sy, sunDir.z);
  var dirLen: f32 = length(rayDir);
  rayDir = select(vec3<f32>(0.0, 1.0, 0.0), rayDir / max(dirLen, 0.0001), dirLen > 0.0001);
  var tEnter: f32 = max(0.0, (baseAlt - worldPos.y) / max(rayDir.y, 0.08));
  var marchLen: f32 = min(slabThick / max(rayDir.y, 0.16), 900.0);
  var steps: i32 = select(lightSteps, 6, lightSteps > 6);
  var stepLen: f32 = marchLen / f32(steps);
  var invScale: f32 = ashfoxCloudInvScale(slabThick);
  var windOffset: vec3<f32> = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  var sigmaEff: f32 = ashfoxCloudEffectiveSigma(stormDeck, layer.z);
  var od: f32 = 0.0;
  for (var i: i32 = 0; i < 6; i += 1) {
    if (i >= steps) { break; }
    var t: f32 = tEnter + (f32(i) + 0.5) * stepLen;
    var wp: vec3<f32> = worldPos + rayDir * t;
    var h01: f32 = clamp((wp.y - baseAlt) / slabThick, 0.0, 1.0);
    od += ashfoxSampleCloudDensity(wp * invScale + windOffset, h01, effCover, effDensity, stormDeck, 0.55) * (stepLen * sigmaEff);
  }
  return max(od, 0.0);
}

// Converts integrated solar optical depth (already contrast-weighted) into bounded direct transmittance.
fn ashfoxCloudTransmittanceFromDepth(opticalDepth: f32, contrast: f32, sunY: f32) -> f32 {
  if (opticalDepth <= 0.0001 || sunY <= 0.004) { return 1.0; }
  var horizonFade: f32 = smoothstep(0.004, 0.10, sunY);
  return mix(1.0, clamp(exp(-opticalDepth), 0.0, 1.0), horizonFade);
}

// Direct world-space cloud shadow transmittance toward sunDir (no 2D plane approximations).
fn ashfoxCloudTransmittance(worldPos: vec3<f32>, sunDir: vec3<f32>, altitude: f32, coverage: f32, density: f32, contrast: f32, storm: f32, time: f32, windDir: vec2<f32>, windSpeed: f32, lightSteps: i32) -> f32 {
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001 || lightSteps <= 0) {
    return 1.0;
  }
  var layer: vec4<f32> = ashfoxCloudLayerState(coverage, density, contrast, storm);
  var od: f32 = ashfoxCloudOpticalDepth(
    worldPos,
    sunDir,
    altitude,
    coverage,
    density,
    contrast,
    storm,
    time,
    windDir,
    windSpeed,
    lightSteps
  );
  return ashfoxCloudTransmittanceFromDepth(od, layer.z, sunDir.y);
}
// @ashfox:generated-end cloudDensity

// @ashfox:generated-start skyPhysical
// Generated from packages/library/sdk/shader-core/skyPhysical.core.glsl (wgsl); do not edit.
fn ashfoxRayleighPhase(cosTheta: f32) -> f32 {
  return 0.0596831 * (1.0 + cosTheta * cosTheta);
}

// Cornette-Shanks Mie phase function matching aerial perspective forward scattering.
fn ashfoxMiePhase(cosTheta: f32, g: f32) -> f32 {
  var g2: f32 = g * g;
  return 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

const ASHFOX_ATMO_PLANET_R_KM: f32 = 6360.0;
const ASHFOX_ATMO_TOP_R_KM: f32 = 6420.0;
const ASHFOX_SUN_ANGULAR_RADIUS_RAD: f32 = 0.004654211;
const ASHFOX_HORIZON_REFRAC_RAD: f32 = 0.009948377;
const ASHFOX_STORM_GLOW_HORIZON: vec3<f32> = vec3<f32>(0.0008, 0.0012, 0.0024);
const ASHFOX_STORM_GLOW_ZENITH: vec3<f32> = vec3<f32>(0.0018, 0.0026, 0.0048);

// Moonless stormy night sky glow shared across sky dome, wet reflections, and SSR misses.
fn ashfoxNightStormGlow(h: f32) -> vec3<f32> {
  var t: f32 = smoothstep(0.0, 0.45, max(h, 0.0));
  return mix(ASHFOX_STORM_GLOW_HORIZON, ASHFOX_STORM_GLOW_ZENITH, t);
}

// Analytic distance from radius r along direction cosine mu to concentric sphere of radius targetR.
fn ashfoxAtmoRayDist(r: f32, mu: f32, targetR: f32) -> f32 {
  var disc: f32 = r * r * (mu * mu - 1.0) + targetR * targetR;
  return max(-r * mu + sqrt(max(disc, 0.0)), 0.0);
}

// Local horizon depression acos(R/(R+h)) computed stably without float32 cancellation.
fn ashfoxHorizonDipRad(heightKm: f32) -> f32 {
  var h: f32 = max(heightKm, 0.0);
  var r: f32 = ASHFOX_ATMO_PLANET_R_KM + h;
  return asin(clamp(sqrt(max(h * (2.0 * ASHFOX_ATMO_PLANET_R_KM + h), 0.0)) / r, 0.0, 1.0));
}

// Exact circular solar disk fraction visible above the refracted curved planet horizon.
fn ashfoxSolarDiskVisFromDip(dip: f32, sunEl: f32) -> f32 {
  var x: f32 = (sunEl + dip + ASHFOX_HORIZON_REFRAC_RAD) / ASHFOX_SUN_ANGULAR_RADIUS_RAD;
  if (x >= 1.0) { return 1.0; }
  if (x <= -1.0) { return 0.0; }
  return clamp(0.5 + (x * sqrt(max(1.0 - x * x, 0.0)) + asin(x)) * 0.3183098861837907, 0.0, 1.0);
}

// Exact circular solar disk fraction visible above the refracted curved planet horizon at heightM.
fn ashfoxSolarDiskVis(heightM: f32, sunDirY: f32) -> f32 {
  var dip: f32 = ashfoxHorizonDipRad(max(heightM, 0.0) * 0.001);
  var sunEl: f32 = asin(clamp(sunDirY, -1.0, 1.0));
  return ashfoxSolarDiskVisFromDip(dip, sunEl);
}

// Refracted slant ray direction cosine clamped to the local horizon depression.
fn ashfoxRefractedSunMu(heightKm: f32, sunDirY: f32) -> f32 {
  var dip: f32 = ashfoxHorizonDipRad(heightKm);
  var sunEl: f32 = asin(clamp(sunDirY, -1.0, 1.0));
  var refracEl: f32 = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  return sin(max(sunEl + refracEl, -dip));
}

// Optical depth along the sun ray (R, M, ozone) from the given count of quadratically spaced points.
fn ashfoxSunOpticalDepth(r: f32, muSun: f32, samples: i32) -> vec3<f32> {
  var tSun: f32 = ashfoxAtmoRayDist(r, muSun, ASHFOX_ATMO_TOP_R_KM);
  var od: vec3<f32> = vec3<f32>(0.0);
  for (var j: i32 = 0; j < samples; j += 1) {
    var u: f32 = (f32(j) + 0.5) / f32(samples);
    var t: f32 = tSun * u * u;
    var ds: f32 = tSun * (2.0 * u / f32(samples));
    var rSample: f32 = sqrt(max(r * r + 2.0 * r * t * muSun + t * t, ASHFOX_ATMO_PLANET_R_KM * ASHFOX_ATMO_PLANET_R_KM));
    var alt: f32 = max(rSample - ASHFOX_ATMO_PLANET_R_KM, 0.0);
    var dR: f32 = exp(-alt / 8.0);
    var dM: f32 = exp(-alt / 1.2);
    var dO: f32 = max(0.0, 1.0 - abs(alt - 25.0) / 15.0);
    od += vec3<f32>(dR, dM, dO) * ds;
  }
  return od;
}

// Slant atmospheric optical transmittance (without solar disk horizon occlusion).
fn ashfoxSunOdTrans(heightM: f32, sunEl: f32, refracEl: f32, betaMExt: f32, sunSamples: i32) -> vec3<f32> {
  var hKm: f32 = max(heightM, 0.0) * 0.001;
  var r: f32 = ASHFOX_ATMO_PLANET_R_KM + hKm;
  var dip: f32 = ashfoxHorizonDipRad(hKm);
  var odSun: vec3<f32> = ashfoxSunOpticalDepth(r, sin(max(sunEl + refracEl, -dip)), sunSamples);
  var betaR: vec3<f32> = vec3<f32>(0.005802, 0.013558, 0.0331);
  var betaO: vec3<f32> = vec3<f32>(0.000650, 0.001881, 0.000085);
  var tau: vec3<f32> = betaR * odSun.x + vec3<f32>(betaMExt * odSun.y) + betaO * odSun.z;
  return exp(-min(tau, vec3<f32>(40.0)));
}

// Altitude-dependent direct solar visibility times slant atmospheric optical transmittance.
fn ashfoxSolarDirectTrans(heightM: f32, sunDirY: f32, mieHalo: f32, sunSamples: i32) -> vec3<f32> {
  var vis: f32 = ashfoxSolarDiskVis(heightM, sunDirY);
  if (vis <= 0.0001) { return vec3<f32>(0.0); }
  var sunEl: f32 = asin(clamp(sunDirY, -1.0, 1.0));
  var refracEl: f32 = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  var betaMExt: f32 = 0.00440 * (0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45);
  return ashfoxSunOdTrans(heightM, sunEl, refracEl, betaMExt, sunSamples) * vis;
}

// Physical single-scattering Rayleigh + Mie + ozone sky, in two parts. The terms hold everything that
// depends on the elevation of the view and are what a table by elevation stores; the phases hold
// everything that depends on the angle to the sun and are evaluated for each pixel.
// Always finite for sun elevations from -10 deg to 90 deg and monotonic in sun elevation.

// Columns: Rayleigh, Mie, and what takes no phase (multiple scattering and the night floor).
fn ashfoxSkyTerms(elevationY: f32, sunDirY: f32, sunColor: vec3<f32>, zenithTint: vec3<f32>, horizonTint: vec3<f32>, mieHalo: f32, viewSamples: i32, sunSamples: i32) -> mat3x3<f32> {
  var mu: f32 = clamp(elevationY, 0.001, 1.0);
  var nightScale: f32 = 1.0 - smoothstep(-0.18, 0.06, sunDirY);
  var nightFloor: vec3<f32> = vec3<f32>(0.0);
  if (nightScale > 0.0) {
    var nightBase: vec3<f32> = mix(vec3<f32>(0.0025, 0.0045, 0.0120), vec3<f32>(0.0008, 0.0016, 0.0055), 1.0 - exp(-mu * 2.8));
    var nightGrad: vec3<f32> = mix(horizonTint, zenithTint, 1.0 - exp(-mu * 3.4));
    nightFloor = (nightBase + nightGrad * 0.006) * nightScale;
  }
  if (ashfoxSolarDiskVis(60000.0, sunDirY) <= 0.0001) {
    return mat3x3<f32>(vec3<f32>(0.0), vec3<f32>(0.0), nightFloor);
  }
  var r0: f32 = ASHFOX_ATMO_PLANET_R_KM + 0.2;
  var tMax: f32 = ashfoxAtmoRayDist(r0, mu, ASHFOX_ATMO_TOP_R_KM);
  var betaR: vec3<f32> = vec3<f32>(0.005802, 0.013558, 0.0331);
  var mieScale: f32 = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  var betaMScat: f32 = 0.003996 * mieScale;
  var betaMExt: f32 = 0.00440 * mieScale;
  var betaO: vec3<f32> = vec3<f32>(0.000650, 0.001881, 0.000085);

  var sumR: vec3<f32> = vec3<f32>(0.0);
  var sumM: vec3<f32> = vec3<f32>(0.0);
  var odView: vec3<f32> = vec3<f32>(0.0);
  var muSun: f32 = clamp(sunDirY, -1.0, 1.0);
  var sunEl: f32 = asin(muSun);
  var refracEl: f32 = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
  var sunRefracEl: f32 = sunEl + refracEl;
  var sinSunRefrac: f32 = sin(sunRefracEl);
  var sunAlwaysVis: bool = sunEl + ASHFOX_HORIZON_REFRAC_RAD >= ASHFOX_SUN_ANGULAR_RADIUS_RAD;

  for (var i: i32 = 0; i < viewSamples; i += 1) {
    var s0: f32 = f32(i) / f32(viewSamples);
    var s1: f32 = f32(i + 1) / f32(viewSamples);
    var t0: f32 = tMax * s0 * s0;
    var t1: f32 = tMax * s1 * s1;
    var tMid: f32 = 0.5 * (t0 + t1);
    var ds: f32 = t1 - t0;

    var r: f32 = sqrt(max(r0 * r0 + 2.0 * r0 * tMid * mu + tMid * tMid, ASHFOX_ATMO_PLANET_R_KM * ASHFOX_ATMO_PLANET_R_KM));
    var alt: f32 = max(r - ASHFOX_ATMO_PLANET_R_KM, 0.0);
    var dR: f32 = exp(-alt / 8.0) * ds;
    var dM: f32 = exp(-alt / 1.2) * ds;
    var dO: f32 = max(0.0, 1.0 - abs(alt - 25.0) / 15.0) * ds;
    odView += vec3<f32>(dR, dM, dO);

    var sunVis: f32 = 1.0;
    var muSC: f32 = sinSunRefrac;
    if (!sunAlwaysVis) {
      var sinDip: f32 = clamp(sqrt(max(alt * (2.0 * ASHFOX_ATMO_PLANET_R_KM + alt), 0.0)) / r, 0.0, 1.0);
      var dip: f32 = asin(sinDip);
      sunVis = ashfoxSolarDiskVisFromDip(dip, sunEl);
      if (sunRefracEl < -dip) { muSC = -sinDip; }
    }
    if (sunVis > 0.0001) {
      var odSun: vec3<f32> = ashfoxSunOpticalDepth(r, muSC, sunSamples);
      var odTotal: vec3<f32> = odView + odSun;
      var tau: vec3<f32> = betaR * odTotal.x + vec3<f32>(betaMExt * odTotal.y) + betaO * odTotal.z;
      var trans: vec3<f32> = exp(-min(tau, vec3<f32>(40.0))) * sunVis;
      sumR += trans * dR;
      sumM += trans * dM;
    }
  }

  // Atmospheric scattering integrates top-of-atmosphere solar irradiance (sunLuma);
  // passing pre-reddened ground sunColor would double-attenuate blue wavelengths via odSun.
  var sunLuma: f32 = max(dot(sunColor, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0001);
  var rayleighSun: vec3<f32> = vec3<f32>(sunLuma);
  var rTerm: vec3<f32> = sumR * betaR * (18.0 * rayleighSun);
  var mTerm: vec3<f32> = sumM * (betaMScat * 18.0 * sunColor);
  // 2nd-order isotropic Rayleigh multiple scattering derived from betaR and zenith-lit optical depth;
  // prevents low-elevation horizon rays from turning ochre/greenish-yellow when single-scatter blue extinguishes.
  var odZ: vec3<f32> = ashfoxSunOpticalDepth(r0, max(sinSunRefrac, 0.25), sunSamples);
  var msGate: f32 = smoothstep(-0.08, 0.12, sunDirY);
  var trZ: vec3<f32> = exp(-min(betaR * odZ.x * 0.3 + vec3<f32>(betaMExt * odZ.y * 0.3), vec3<f32>(40.0)));
  var msTerm: vec3<f32> = (vec3<f32>(1.0) - exp(-min(betaR * odView.x, vec3<f32>(40.0))))
    * (betaR / 0.0331) * trZ * (sunLuma * (18.0 * 0.0596831 * 0.9 * 0.65) * msGate);
  return mat3x3<f32>(rTerm, mTerm, msTerm + nightFloor);
}

fn ashfoxSkyFromTerms(dir: vec3<f32>, sunDir: vec3<f32>, sunColor: vec3<f32>, alpenglow: f32, terms: mat3x3<f32>) -> vec3<f32> {
  var mu: f32 = clamp(dir.y, 0.001, 1.0);
  var cosTheta: f32 = clamp(dot(dir, sunDir), -1.0, 1.0);
  var rTerm: vec3<f32> = terms[0];
  var mTerm: vec3<f32> = terms[1];
  var mieRatio: f32 = length(mTerm) / max(length(rTerm) + length(mTerm), 0.0001);
  var mieG: f32 = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  var scatter: vec3<f32> = rTerm * ashfoxRayleighPhase(cosTheta) + mTerm * ashfoxMiePhase(cosTheta, mieG) + terms[2];
  // Strictly low-sun directional alpenglow toward the sun; fades out before noon so day horizon stays cool.
  var lowHorizon: f32 = exp(-mu * 5.5) * smoothstep(-0.08, 0.04, sunDir.y) * smoothstep(0.38, 0.10, sunDir.y) * clamp(alpenglow, 0.0, 1.5);
  var cPos: f32 = max(cosTheta, 0.0);
  var sunAlign: f32 = cPos * cPos;
  scatter += sunColor * vec3<f32>(0.24, 0.11, 0.03) * lowHorizon * sunAlign;

  return max(scatter, vec3<f32>(0.0));
}

// Terms and phases at one pixel, for a caller without a table.
fn ashfoxEvalPhysicalSky(dir: vec3<f32>, sunDir: vec3<f32>, sunColor: vec3<f32>, zenithTint: vec3<f32>, horizonTint: vec3<f32>, mieHalo: f32, alpenglow: f32, viewSamples: i32, sunSamples: i32) -> vec3<f32> {
  var terms: mat3x3<f32> = ashfoxSkyTerms(dir.y, sunDir.y, sunColor, zenithTint, horizonTint, mieHalo, viewSamples, sunSamples);
  return ashfoxSkyFromTerms(dir, sunDir, sunColor, alpenglow, terms);
}

// Energy-bounded solar disc and directional forward Mie excess (g=0.94 minus LUT base g=0.78)
// weighted by atmospheric optical depth and strict above-horizon visibility.

// What the disc takes from the sun path, the same for every pixel: rgb transmittance, a Mie depth.
fn ashfoxSunDiscTerms(sunDir: vec3<f32>, mieHalo: f32, sunSamples: i32) -> vec4<f32> {
  var muSun: f32 = clamp(sunDir.y, 0.0, 1.0);
  var odSun: vec3<f32> = ashfoxSunOpticalDepth(ASHFOX_ATMO_PLANET_R_KM + 0.2, muSun, sunSamples);
  var mieScale: f32 = 0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45;
  var tau: vec3<f32> = vec3<f32>(0.005802, 0.013558, 0.0331) * odSun.x + vec3<f32>(0.00440 * mieScale * odSun.y) + vec3<f32>(0.000650, 0.001881, 0.000085) * odSun.z;
  var trans: vec3<f32> = exp(-min(tau, vec3<f32>(40.0)));
  return vec4<f32>(trans, 0.003996 * mieScale * odSun.y);
}

fn ashfoxEvalSunDisc(dir: vec3<f32>, sunDir: vec3<f32>, sunColor: vec3<f32>, discTerms: vec4<f32>) -> vec3<f32> {
  var sunVis: f32 = ashfoxSolarDiskVis(0.0, sunDir.y);
  var horizonVis: f32 = smoothstep(-0.004, 0.02, dir.y);
  var vis: f32 = sunVis * horizonVis;
  if (vis <= 0.0001) { return vec3<f32>(0.0); }
  var cosTheta: f32 = clamp(dot(dir, sunDir), -1.0, 1.0);
  var discTrans: vec3<f32> = mix(vec3<f32>(1.0), discTerms.rgb, 0.55);
  var disc: f32 = smoothstep(0.99935, 0.99982, cosTheta);
  var mieExcess: f32 = max(ashfoxMiePhase(cosTheta, 0.94) - ashfoxMiePhase(cosTheta, 0.78), 0.0);
  return sunColor * discTrans * (disc * 24.0 + mieExcess * discTerms.a * 18.0) * vis;
}
// @ashfox:generated-end skyPhysical

// @ashfox:generated-start skyClouds
// Generated from packages/library/sdk/shader-core/skyClouds.core.glsl (wgsl); do not edit.
// Normalized Henyey-Greenstein phase function (integrates to 1 over 4*pi sr).
fn ashfoxCloudHg(cosTheta: f32, g: f32) -> f32 {
  var gg: f32 = clamp(g, -0.92, 0.92);
  var g2: f32 = gg * gg;
  var denom: f32 = max(1.0 + g2 - 2.0 * gg * clamp(cosTheta, -1.0, 1.0), 0.0004);
  return (1.0 - g2) / (12.566370614359172 * denom * sqrt(denom));
}

// Normalized dual Henyey-Greenstein mixture: forward silver rim lobe + broader opposing lobe.
fn ashfoxCloudDualHg(cosTheta: f32, gFwd: f32, gBack: f32, fwdWeight: f32) -> f32 {
  return mix(ashfoxCloudHg(cosTheta, gBack), ashfoxCloudHg(cosTheta, gFwd), clamp(fwdWeight, 0.0, 1.0));
}

// Phase function with isotropic = 1, c = cosine of view ray and sun.
fn ashfoxCloudPhase(g: f32, c: f32) -> f32 {
  var d: f32 = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (d * sqrt(d));
}

// The first three scattering orders toward the view. The first is the droplets' measured phase
// function, by the fit of Jendersie and d'Eon 2023 (doi 10.1145/3587421.3595409) at their diameter.
fn ashfoxCloudPhases(c: f32) -> vec3<f32> {
  let diameter: f32 = 10.0;
  var gHg: f32 = exp(-0.09905673 / (diameter - 1.67154));
  var gD: f32 = exp(-2.20679 / (diameter + 3.91029) - 0.428934);
  var alpha: f32 = exp(3.62489 - 8.29288 / (diameter + 5.52825));
  var weight: f32 = exp(-0.599085 / (diameter - 0.641583) - 0.665888);
  var broad: f32 = ashfoxCloudPhase(gD, c) * (1.0 + alpha * c * c) / (1.0 + alpha * (1.0 + 2.0 * gD * gD) / 3.0);
  var g2: f32 = ASHFOX_CLOUD_ASYMMETRY * ASHFOX_CLOUD_ASYMMETRY;
  return vec3<f32>(mix(ashfoxCloudPhase(gHg, c), broad, weight), ashfoxCloudPhase(g2, c), ashfoxCloudPhase(g2 * ASHFOX_CLOUD_ASYMMETRY, c));
}

// The sun's light a cloud sample sends toward the view: the orders still beamed, and the rest as
// diffuse light. sunDepth is the optical depth toward the sun, columnDepth that of the whole column.
fn ashfoxCloudSunLight(sunRad: vec3<f32>, phases: vec3<f32>, sunDepth: f32, columnDepth: f32) -> vec3<f32> {
  var t: f32 = sunDepth;
  var e: f32 = exp(-t);
  var beamed: f32 = e * (phases.x + t * phases.y + 0.5 * t * t * phases.z);
  var spread: f32 = 2.0 * max(ashfoxCloudDiffuse(t, max(columnDepth, t)) - e * (1.0 + t + 0.5 * t * t), 0.0);
  return sunRad * (beamed + spread);
}

// The sky's and the ground's light on the same sample, over the vertical depth of its column.
fn ashfoxCloudSkyLight(skyDiffuse: vec3<f32>, ground: vec3<f32>, sunDirY: f32, sunDepth: f32, columnDepth: f32) -> vec3<f32> {
  var rise: f32 = max(sunDirY, 0.0);
  var u: f32 = sunDepth * rise;
  var w: f32 = max(columnDepth, sunDepth) * rise;
  return 0.5 * (skyDiffuse * ashfoxCloudDiffuse(u, w) + ground * (ashfoxCloudDiffuse(w, w) * ashfoxCloudDiffuse(w - u, w)));
}

// Evaluates hoisted closed-form exponential height-fog transmittance for upward cloud rays (dir.y > 0).
fn ashfoxCloudAerialTrans(segT: f32, fogRho: f32, fogTCross: f32, fogKd: f32, fogInvKd: f32, fogExpH0: f32) -> f32 {
  if (fogRho <= 0.0) { return 1.0; }
  var od: f32 = fogRho * min(segT, fogTCross);
  var s: f32 = segT - fogTCross;
  if (s > 0.0) {
    var x: f32 = fogKd * s;
    var hTerm: f32 = select(s * (1.0 - 0.5 * x + x * x * 0.1666667), (1.0 - exp(-x)) * fogInvKd, x > 0.001);
    od += fogExpH0 * hTerm;
  }
  return exp(-min(od, 40.0));
}

// Evaluates single-sample cloud radiance from resolved diffuse sky scatter and slab-interpolated
// direct solar visibility/transmittance along the continuous solar direction (no fixed floors).
fn ashfoxEvalCloudLit(baseSampleP: vec3<f32>, stepSampleP: vec3<f32>, relR2: f32, relDotL: f32, hM: f32, h01: f32, lDetail: f32, lightDirY: f32, baseAlt: f32, slabThick: f32, invSlabThick: f32, cov: f32, optDensity: f32, stormDeck: f32, sigmaEff: f32, lSteps: i32, p0: f32, p1: f32, p2: f32, backMask: f32, skyDiffuse: vec3<f32>, ambLo: f32, skyOccScale: f32, sunActive: bool, sunC0: vec3<f32>, sunC1: vec3<f32>, sunC2: vec3<f32>, sunVisParams: vec3<f32>) -> vec3<f32> {
  // Diffuse sky scatter occluded by overlying slab optical depth (no artificial brightness floor).
  var ambAtten: f32 = mix(ambLo, 1.0, smoothstep(0.06, 0.88, h01));
  var skyOcc: f32 = select(1.0, mix(1.0, exp(skyOccScale * (1.0 - smoothstep(0.04, 0.92, h01))), stormDeck), stormDeck > 0.0001);
  var ambRad: vec3<f32> = skyDiffuse * (ambAtten * skyOcc);
  if (!sunActive) { return ambRad; }
  var sunRad: vec3<f32> = max(sunC0 + h01 * (sunC1 + h01 * sunC2), vec3<f32>(0.0));
  if (sunVisParams.x < 0.9999) {
    sunRad *= ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad(max(hM, 0.0) * 0.001), sunVisParams.z);
  }
  if (max(sunRad.r, max(sunRad.g, sunRad.b)) <= 0.0001) { return ambRad; }
  var odLight: f32 = 0.0;
  var lPrev: f32 = 0.0;
  var lDist: f32 = slabThick * 0.12;
  for (var l: i32 = 0; l < 4; l += 1) {
    if (l >= lSteps || odLight >= 20.0) { break; }
    var lMid: f32 = 0.5 * (lPrev + lDist);
    var rawLh: f32 = (sqrt(max(relR2 + relDotL * lMid + lMid * lMid, 0.0)) - 18000.0 - baseAlt) * invSlabThick;
    if (rawLh >= 1.0 && lightDirY > 0.0) { break; }
    if (rawLh <= 0.0 && lightDirY < 0.0) { break; }
    if (rawLh > 0.0 && rawLh < 1.0) {
      odLight += ashfoxSampleCloudDensity(baseSampleP + stepSampleP * lMid, rawLh, cov, optDensity, stormDeck, lDetail) * ((lDist - lPrev) * sigmaEff);
    }
    lPrev = lDist;
    lDist *= 1.95;
  }
  // Energy-bounded 3-order Beer-Lambert multiple scattering (weights 1, 0.5, 0.25 normalized by 1.75).
  var ms: f32 = (exp(-odLight) * p0 + 0.50 * exp(-odLight * 0.45) * p1 + 0.25 * exp(-odLight * 0.2025) * p2) * 0.5714286;
  // Bounded Beer-Powder in [0.34, 1.0], fading off in forward scatter to preserve silver rims.
  var powder: f32 = mix(1.0, mix(0.34, 1.0, 1.0 - exp(-2.0 * odLight)), backMask * 0.62);
  return ambRad + sunRad * (ms * powder);
}

// The largest error the early end of the march may add, in linear scene radiance.
const ASHFOX_CLOUD_STOP_ERROR: f32 = 0.002;

// Shared volumetric cloud march using precomputed slab solar transmittance (zero per-sample sun OD).
fn ashfoxEvalCloudTransportSlab(viewSteps: i32, lightSteps: i32, camPos: vec3<f32>, dir: vec3<f32>, sunDir: vec3<f32>, sunColor: vec3<f32>, skyDiffuse: vec3<f32>, skyScatter: vec3<f32>, coverage: f32, density: f32, contrast: f32, altitude: f32, time: f32, windDir: vec2<f32>, windSpeed: f32, aerialDensity: f32, aerialFalloff: f32, aerialRefY: f32, sunOdLo: vec3<f32>, sunOdMid: vec3<f32>, sunOdHi: vec3<f32>, sunVisParams: vec3<f32>, sunDisc: vec3<f32>) -> vec4<f32> {
  var optDensity: f32 = max(density, 0.0);
  if (dir.y <= 0.008 || coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4<f32>(0.0);
  }
  var maxTotal: i32 = select(viewSteps, 128, viewSteps > 128);
  var refineBudget: i32 = select(select(2, 3, maxTotal >= 40), 4, maxTotal >= 72);
  var maxBase: i32 = select(1, maxTotal - refineBudget, maxTotal > refineBudget);
  var lSteps: i32 = select(select(lightSteps, 1, lightSteps < 1), 4, lightSteps > 4);
  var layer: vec4<f32> = ashfoxCloudLayerState(coverage, density, contrast, 0.0);
  var cov: f32 = layer.x;
  var stormDeck: f32 = smoothstep(0.66, 0.96, cov);
  var baseAlt: f32 = clamp(altitude, 90.0, 900.0);
  var slabThick: f32 = layer.w;
  var invSlabThick: f32 = 1.0 / slabThick;
  var span: vec2<f32> = ashfoxCloudShellSpan(dir.y, camPos.y, baseAlt, slabThick);
  var marchLen: f32 = span.y - span.x;
  if (marchLen <= 1.0) { return vec4<f32>(0.0); }
  var invScale: f32 = ashfoxCloudInvScale(slabThick);
  var sigmaEff: f32 = ashfoxCloudEffectiveSigma(stormDeck, layer.z);
  // Optical-depth-aware footprint spacing: keep dense storm decks at full 0.055-cell resolution
  // while scaling optically thinner fair skies cleanly inside [0.055, 0.120] within maxBase.
  var sigmaRef: f32 = max(optDensity * sigmaEff, 0.01);
  var effCell: f32 = clamp(0.008 / sigmaRef, 0.055, 0.120);
  var footprintSteps: f32 = ceil(marchLen * invScale / effCell);
  var steps: i32 = i32(clamp(footprintSteps, f32(min(14, maxBase)), f32(maxBase)));
  var stepLen: f32 = marchLen / f32(steps);
  var lightDir: vec3<f32> = vec3<f32>(0.0, 1.0, 0.0);
  if (length(sunDir) > 0.0001) {
    lightDir = normalize(sunDir);
  }
  var sunActive: bool = sunVisParams.y > 0.0001;
  var p0: f32 = 0.0;
  var p1: f32 = 0.0;
  var p2: f32 = 0.0;
  var backMask: f32 = 0.0;
  var twoCosTheta: f32 = 0.0;
  var sunC0: vec3<f32> = vec3<f32>(0.0);
  var sunC1: vec3<f32> = vec3<f32>(0.0);
  var sunC2: vec3<f32> = vec3<f32>(0.0);
  if (sunActive) {
    var cosTheta: f32 = clamp(dot(dir, lightDir), -1.0, 1.0);
    twoCosTheta = 2.0 * dot(dir, lightDir);
    // Precompute normalized dual-HG phase for 3 bounded scattering orders (decreasing anisotropy).
    p0 = min(12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78, -0.32, 0.68), 3.6);
    p1 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.48, -0.32 * 0.48, 0.68);
    p2 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.2304, -0.32 * 0.2304, 0.68);
    backMask = smoothstep(0.45, -0.35, cosTheta);
    var sunScale: vec3<f32> = sunColor * (1.50 * mix(1.0, 0.72, stormDeck));
    sunC0 = sunOdLo * sunScale;
    sunC1 = (-3.0 * sunOdLo + 4.0 * sunOdMid - sunOdHi) * sunScale;
    sunC2 = (2.0 * (sunOdLo - 2.0 * sunOdMid + sunOdHi)) * sunScale;
  }
  var ambLo: f32 = mix(0.34, 0.16, stormDeck);
  var skyOccScale: f32 = select(0.0, -optDensity * sigmaEff * slabThick * 0.085, stormDeck > 0.0001);

  var windOffset: vec3<f32> = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  var camSampleP: vec3<f32> = camPos * invScale + windOffset;
  var dirSampleP: vec3<f32> = dir * invScale;
  var stepSampleP: vec3<f32> = lightDir * invScale;
  var rCam: f32 = 18000.0 + camPos.y;
  var rCam2: f32 = rCam * rCam;
  var twoRCamMu: f32 = 2.0 * rCam * dir.y;
  var twoRCamLightY: f32 = 2.0 * rCam * lightDir.y;
  // Hoist closed-form aerial height-fog invariants (dir.y > 0.008 guarantees upward rays).
  var fogRho: f32 = max(aerialDensity, 0.0);
  var fogK: f32 = max(aerialFalloff, 0.0);
  var fogLo: f32 = camPos.y - aerialRefY;
  var fogTCross: f32 = select(0.0, -fogLo / dir.y, fogLo < 0.0);
  var fogKd: f32 = fogK * dir.y;
  var fogInvKd: f32 = select(0.0, 1.0 / max(fogKd, 0.000001), fogKd > 0.000001);
  var fogExpH0: f32 = select(0.0, fogRho * exp(-fogK * max(fogLo, 0.0)), fogRho > 0.0);
  // Nyquist band-limit derived from ray step length in noise-space units so grazing rays never slice.
  var nyquistWeight: f32 = 1.0 - smoothstep(0.09, 0.24, stepLen * invScale);

  // Deterministic even strata with trapezoidal boundary/gradient midpoint refinement (zero jitter, zero skips).
  // Single density and light call sites keep shader IR compact for software LLVM JIT without altering output.
  var trans: f32 = 1.0;
  // The transmittance at which light is no longer gathered; past it only the density is read, and
  // what was gathered stands for the whole of the opacity. The march ends once what is left of the
  // radiance behind the ray is within the stop error, so only a ray at the sun reads far past it.
  var behind: vec3<f32> = skyScatter + sunDisc;
  var stopTrans: f32 = ASHFOX_CLOUD_STOP_ERROR / max(1.0, max(behind.r, max(behind.g, behind.b)));
  var cut: f32 = 1.0;
  var scatter: vec3<f32> = vec3<f32>(0.0);
  var prevD: f32 = 0.0;
  var prevCol: vec3<f32> = vec3<f32>(0.0);
  var prevT: f32 = span.x;
  var hasPrev: bool = false;
  var i: i32 = 0;
  var phase: i32 = 0;
  var pendingT: f32 = 0.0;
  var pendingD: f32 = 0.0;
  for (var iter: i32 = 0; iter < 132; iter += 1) {
    if (trans < stopTrans || (phase == 0 && i >= steps)) { break; }
    var t: f32 = select(select(span.x + (f32(i) + 0.5) * stepLen, 0.5 * (prevT + pendingT), phase == 1), pendingT, phase == 2);
    if (phase == 0) {
      i += 1;
    }
    var relR2: f32 = max(rCam2 + (twoRCamMu + t) * t, 0.0);
    var hM: f32 = sqrt(relR2) - 18000.0;
    var h01: f32 = clamp((hM - baseAlt) * invSlabThick, 0.0, 1.0);
    // Keep foreground/midground hero clouds crisply carved while suppressing far horizon shimmer and step slicing.
    var detailWeight: f32 = (1.0 - smoothstep(850.0, 2200.0, t)) * nyquistWeight;
    var sampleP: vec3<f32> = camSampleP + dirSampleP * t;
    var d: f32 = pendingD;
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
        var segCheck: f32 = t - prevT;
        var edgeCross: bool = (prevD <= 0.002 && d > 0.002) || (prevD > 0.002 && d <= 0.002);
        var steepJump: bool = abs(d - prevD) * segCheck * sigmaEff > 0.30;
        if (edgeCross || steepJump) {
          refineBudget -= 1;
          pendingT = t;
          pendingD = d;
          phase = 1;
          continue;
        }
      }
    } else {
      phase = select(0, 2, phase == 1);
    }
    var segLen: f32 = select(t - span.x, t - prevT, hasPrev);
    var tau: f32 = select(0.5 * d, 0.5 * (prevD + d), hasPrev) * segLen * sigmaEff;
    var segT: f32 = select(t, 0.5 * (prevT + t), hasPrev);
    var tAtmo: f32 = select(1.0, ashfoxCloudAerialTrans(segT, fogRho, fogTCross, fogKd, fogInvKd, fogExpH0), tau > 0.0001);
    var sampleCol: vec3<f32> = vec3<f32>(0.0);
    if (d > 0.002 && cut == 1.0) {
      sampleCol = skyScatter;
      if (tAtmo > 0.0001) {
        sampleCol = ashfoxEvalCloudLit(sampleP, stepSampleP, relR2, twoCosTheta * t + twoRCamLightY, hM, h01, detailWeight * 0.55, lightDir.y, baseAlt, slabThick, invSlabThick, cov, optDensity, stormDeck, sigmaEff, lSteps, p0, p1, p2, backMask, skyDiffuse, ambLo, skyOccScale, sunActive, sunC0, sunC1, sunC2, sunVisParams);
      }
    }
    if (tau > 0.0001) {
      var stepTrans: f32 = exp(-tau);
      var segCol: vec3<f32> = select(select(prevCol, sampleCol, d > 0.002), 0.5 * (prevCol + sampleCol), hasPrev && prevD > 0.002 && d > 0.002);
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
    var tailLen: f32 = max(span.y - prevT, 0.0);
    var tailTau: f32 = 0.5 * prevD * tailLen * sigmaEff;
    var tailTrans: f32 = exp(-tailTau);
    var segT: f32 = prevT + 0.5 * tailLen;
    var tAtmo: f32 = ashfoxCloudAerialTrans(segT, fogRho, fogTCross, fogKd, fogInvKd, fogExpH0);
    if (cut == 1.0) {
      scatter += trans * mix(skyScatter, prevCol, tAtmo) * (1.0 - tailTrans);
    }
    trans *= tailTrans;
  }
  if (cut < 1.0) {
    scatter *= (1.0 - trans) / (1.0 - cut);
  }

  return vec4<f32>(scatter, clamp(1.0 - trans, 0.0, 1.0));
}

// Canonical world-anchored 3D volumetric cloud transport using deterministic bounded stratification,
// footprint-aware trapezoidal boundary/gradient refinement, altitude-dependent solar visibility,
// resolved sky diffuse scatter, and per-sample aerial transmittance independent of cloud opacity.
fn ashfoxEvalCloudTransport(viewSteps: i32, lightSteps: i32, camPos: vec3<f32>, dir: vec3<f32>, sunDir: vec3<f32>, sunColor: vec3<f32>, skyDiffuse: vec3<f32>, skyScatter: vec3<f32>, coverage: f32, density: f32, contrast: f32, altitude: f32, time: f32, windDir: vec2<f32>, windSpeed: f32, mieHalo: f32, aerialDensity: f32, aerialFalloff: f32, aerialRefY: f32, sunSamples: i32) -> vec4<f32> {
  var optDensity: f32 = max(density, 0.0);
  if (dir.y <= 0.008 || coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4<f32>(0.0);
  }
  var layer: vec4<f32> = ashfoxCloudLayerState(coverage, density, contrast, 0.0);
  var baseAlt: f32 = clamp(altitude, 90.0, 900.0);
  var slabThick: f32 = layer.w;
  var sy: f32 = 1.0;
  if (length(sunDir) > 0.0001) {
    sy = sunDir.y / length(sunDir);
  }
  var sunEl: f32 = asin(clamp(sy, -1.0, 1.0));
  var visLo: f32 = ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad(baseAlt * 0.001), sunEl);
  var visHi: f32 = ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad((baseAlt + slabThick) * 0.001), sunEl);
  var odLo: vec3<f32> = vec3<f32>(0.0);
  var odMid: vec3<f32> = vec3<f32>(0.0);
  var odHi: vec3<f32> = vec3<f32>(0.0);
  if (visHi > 0.0001) {
    var refracEl: f32 = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
    var betaMExt: f32 = 0.00440 * (0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45);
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
    vec3<f32>(visLo, visHi, sunEl),
    ashfoxEvalSunDisc(dir, sunDir, sunColor, ashfoxSunDiscTerms(sunDir, mieHalo, sunSamples))
  );
}

// Preserves the canonical volume entry while delegating directly to the single transport path.
fn ashfoxEvalCloudVolume(viewSteps: i32, lightSteps: i32, camPos: vec3<f32>, dir: vec3<f32>, sunDir: vec3<f32>, sunColor: vec3<f32>, skyHorizon: vec3<f32>, skyZenith: vec3<f32>, coverage: f32, density: f32, contrast: f32, altitude: f32, time: f32, windDir: vec2<f32>, windSpeed: f32, sunSamples: i32) -> vec4<f32> {
  var skyDiffuse: vec3<f32> = mix(skyHorizon, skyZenith, 0.45);
  var skyScatter: vec3<f32> = mix(skyHorizon, skyZenith, smoothstep(0.0, 0.65, max(dir.y, 0.0)));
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
fn ashfoxEvalCloudLayers(layerCount: i32, dir: vec3<f32>, sunDir: vec3<f32>, sunColor: vec3<f32>, skyHorizon: vec3<f32>, skyZenith: vec3<f32>, coverage: f32, density: f32, contrast: f32, altitude: f32, time: f32, sunSamples: i32) -> vec4<f32> {
  var viewSteps: i32 = select(select(select(0, 14, layerCount >= 1), 22, layerCount >= 2), 32, layerCount >= 3);
  var lightSteps: i32 = select(3, 4, layerCount >= 2);
  return ashfoxEvalCloudVolume(
    viewSteps,
    lightSteps,
    vec3<f32>(0.0),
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
    vec2<f32>(0.9207, 0.3902),
    7.5,
    sunSamples
  );
}
// @ashfox:generated-end skyClouds

fn ashfox_eval_sky_background(
    cam_pos: vec3<f32>,
    dir_in: vec3<f32>,
    sun_dir_in: vec3<f32>,
    sun_color: vec3<f32>,
    zenith_tint: vec3<f32>,
    horizon_tint: vec3<f32>,
    haze: vec3<f32>,
    ground: vec3<f32>,
    mie_halo: f32,
    alpenglow: f32,
    rain_haze: f32,
    cloud_cover: f32,
    cloud_density: f32,
    cloud_contrast: f32,
    cloud_altitude: f32,
    aerial_density: f32,
    aerial_falloff: f32,
    aerial_ref_y: f32,
    time_s: f32,
) -> vec3<f32> {
    let dir = normalize(dir_in);
    let sun_dir = normalize(sun_dir_in);
    let h = dir.y;
    let storm = clamp(rain_haze, 0.0, 1.0);
    let day_haze = smoothstep(-0.12, 0.06, sun_dir.y);
    let layer = ashfoxCloudLayerState(cloud_cover, cloud_density, cloud_contrast, storm);
    var scatter = ashfoxEvalPhysicalSky(dir, sun_dir, sun_color, zenith_tint, horizon_tint, mie_halo, alpenglow, 8, 3);
    let night_storm = storm * (1.0 - day_haze);
    if night_storm > 0.001 {
        scatter = mix(scatter, max(scatter, ashfoxNightStormGlow(h)), night_storm * 0.9);
    }
    var cloud = vec4<f32>(0.0);
    if dir.y > 0.008 && layer.x > 0.001 && layer.y > 0.001 {
        let sky_hor = ashfoxEvalPhysicalSky(normalize(vec3<f32>(dir.x, 0.08, dir.z)), sun_dir, sun_color, zenith_tint, horizon_tint, mie_halo, alpenglow, 8, 3);
        let sky_zen = ashfoxEvalPhysicalSky(vec3<f32>(0.0, 1.0, 0.0), sun_dir, sun_color, zenith_tint, horizon_tint, mie_halo, alpenglow, 8, 3);
        let sky_diff = mix(sky_hor, sky_zen, 0.45);
        cloud = ashfoxEvalCloudTransport(
            48,
            4,
            cam_pos,
            dir,
            sun_dir,
            sun_color,
            sky_diff,
            scatter,
            layer.x,
            layer.y,
            layer.z,
            cloud_altitude,
            time_s,
            ASHFOX_CLOUD_WIND_DIR,
            ASHFOX_CLOUD_WIND_SPEED,
            mie_halo,
            aerial_density,
            aerial_falloff,
            aerial_ref_y,
            3,
        );
    }
    let night_hor = mix(0.0006, 0.0018, storm);
    var col = mix(scatter, mix(haze * mix(night_hor, 1.0, day_haze), ground, 0.45), 1.0 - smoothstep(-0.04, 0.0, h));
    col = col * (1.0 - cloud.a) + cloud.rgb;
    col += ashfoxEvalSunDisc(dir, sun_dir, sun_color, ashfoxSunDiscTerms(sun_dir, mie_halo, 3)) * clamp(1.0 - cloud.a, 0.0, 1.0);
    if storm > 0.001 {
        let haze_luma = dot(haze, vec3<f32>(0.2126, 0.7152, 0.0722));
        var mist_col = mix(haze, vec3<f32>(haze_luma), 0.78 + 0.22 * storm) * mix(night_hor, mix(0.68, 0.36, storm), day_haze);
        if night_storm > 0.001 {
            mist_col = mix(mist_col, vec3<f32>(0.0012, 0.0016, 0.003), night_storm * 0.9);
        }
        let band = exp(-max(h, 0.0) * mix(5.6, 3.8, storm));
        col = mix(col, mist_col, clamp(storm * 0.62 * band, 0.0, 0.72));
    }
    return max(col, vec3<f32>(0.0));
}
