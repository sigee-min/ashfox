// Canonical world-space 3D cloud density, wind advection, shell geometry, and optical depth
// transport shared across sky dome, terrain CSM shadows, water direct lighting, and light shafts.
// Pure kernels are generated from packages/library/sdk/shader-core/cloudDensity.core.glsl.

// The cloud field (spec/cloudField.ts), repeating and linear.
uniform highp sampler3D uAshfoxCloudNoise;
vec2 ashfoxCloudFieldTexel(vec3 uvw) {
  return textureLod(uAshfoxCloudNoise, uvw, 0.0).rg;
}

// @ashfox:generated-start cloudDensity
// Generated from packages/library/sdk/shader-core/cloudDensity.core.glsl (glsl); do not edit.
float ashfoxCloudRemap(float val, float lo, float hi, float newLo, float newHi) {
  return newLo + (val - lo) * (newHi - newLo) / max(hi - lo, 0.0001);
}

// Canonical extinction coefficient (m^-1 per unit density) shared across view, light, and shadow queries.
float ashfoxCloudExtinctionSigma(float stormDeck) {
  return mix(0.044, 0.062, clamp(stormDeck, 0.0, 1.0));
}

// Canonical Beer-Lambert contrast multiplier shared across view, light, and shadow queries.
float ashfoxCloudBeerK(float contrast) {
  return 0.72 + 0.44 * max(contrast, 0.0);
}

// Effective extinction (m^-1 per unit density) combining storm deck and authored contrast once.
float ashfoxCloudEffectiveSigma(float stormDeck, float contrast) {
  return ashfoxCloudExtinctionSigma(stormDeck) * ashfoxCloudBeerK(contrast);
}

// The two noises, read from the cloud field (spec/cloudField.ts). Each engine supplies
// ashfoxCloudFieldTexel: its stored texel at normalized coordinates, repeating, linear, no mips.
float ashfoxPerlin3(vec3 p) {
  return ashfoxCloudFieldTexel(p / 16.0).x * 1.5 - 0.25;
}

// Rotated 3-octave 3D gradient Perlin FBM with exact analytical early-outs
// (ashfoxPerlin3 max = 1.25 -> octaves 1+2 <= 0.575, octave 2 <= 0.20); returns -1.0 on skip.
float ashfoxPerlinFbm3(vec3 p, float sNeed) {
  const mat3 rot = mat3(
    0.00, 0.80, 0.60,
    -0.80, 0.36, -0.48,
    -0.60, -0.48, 0.64
  );
  float s = 0.0;
  vec3 q = p;
  for (int o = 0; o < 3; o++) {
    float w = ((o == 0) ? (0.54) : (((o == 1) ? (0.30) : (0.16))));
    s += w * ashfoxPerlin3(q);
    if (o < 2 && s + ((o == 0) ? (0.575) : (0.20)) <= sNeed) return -1.0;
    if (o < 2) {
      q = rot * q * 2.08 + ((o == 0) ? (vec3(11.3, 5.7, 17.1)) : (vec3(7.1, 13.4, 3.9)));
    }
  }
  return clamp((s - 0.28) / 0.44, 0.0, 1.0);
}

// 1 - F1 cell noise.
float ashfoxWorley3(vec3 p) {
  return ashfoxCloudFieldTexel(p / 16.0).y;
}

// The noise threshold at which the layer holds cloud over the share cov of the sky, measured on
// the field; linear between the points and continued straight outside.
float ashfoxCloudCoverThreshold(float cov) {
  if (cov < 0.20) return mix(0.643, 0.575, (cov - 0.10) / 0.10);
  if (cov < 0.32) return mix(0.575, 0.521, (cov - 0.20) / 0.12);
  if (cov < 0.44) return mix(0.521, 0.476, (cov - 0.32) / 0.12);
  if (cov < 0.55) return mix(0.476, 0.436, (cov - 0.44) / 0.11);
  if (cov < 0.65) return mix(0.436, 0.399, (cov - 0.55) / 0.10);
  if (cov < 0.75) return mix(0.399, 0.369, (cov - 0.65) / 0.10);
  if (cov < 0.84) return mix(0.369, 0.346, (cov - 0.75) / 0.09);
  if (cov < 0.92) return mix(0.346, 0.306, (cov - 0.84) / 0.08);
  return mix(0.306, 0.242, (cov - 0.92) / 0.05);
}

// Altitude shaping: flat condensation base, rounded cumulus turrets, deeper stratocumulus under storm cover.
float ashfoxCloudHeightProfile(float h01, float coverage, float stormDeck) {
  float baseIn = smoothstep(0.0, mix(0.14, 0.07, stormDeck), h01);
  float cumulusOut = 1.0 - smoothstep(mix(0.36, 0.72, coverage), mix(0.84, 1.0, coverage), h01);
  float anvilOut = 1.0 - smoothstep(0.74, 1.0, h01);
  return baseIn * mix(cumulusOut, anvilOut, stormDeck * 0.72);
}

// Single canonical world-anchored 3D convection field shared by sky view, light, and shadow marches.
// Uses exact analytical early-outs (ashfoxPerlin3 max = 1.25 -> octaves 1+2 <= 0.575, octave 2 <= 0.20,
// and shape <= perlin before macro Worley) so empty samples exit with zero density or shadow delta.
float ashfoxSampleCloudDensity(
  vec3 p,
  float h01,
  float coverage,
  float optDensity,
  float stormDeck,
  float detailWeight
) {
  float profile = ashfoxCloudHeightProfile(h01, coverage, stormDeck);
  if (profile <= 0.002) return 0.0;
  // Turned once, so that no lattice direction of the field lines up with the world.
  vec3 ps = mat3(0.00, 0.80, 0.60, -0.80, 0.36, -0.48, -0.60, -0.48, 0.64) * (p * vec3(1.0, 0.80, 1.0));
  float covLo = ashfoxCloudCoverThreshold(clamp(coverage, 0.0, 1.0));
  float profScale = 0.58 + 0.42 * profile;
  float sNeedLocal = 0.28 + 0.44 * (covLo / profScale);
  float perlin = ashfoxPerlinFbm3(ps, sNeedLocal);
  if (perlin < 0.0 || perlin * profScale <= covLo) return 0.0;
  // Carve crevices out of the connected Perlin convection field instead of adding round Worley spheres.
  float worleyMacro = ashfoxWorley3(ps * 1.48 + vec3(3.1, -1.7, 5.4));
  float carveMacro = (1.0 - worleyMacro) * mix(0.36, 0.28, stormDeck);
  float shape = clamp(ashfoxCloudRemap(perlin, carveMacro, 1.0, 0.0, 1.0), 0.0, 1.0);
  float baseD = clamp(ashfoxCloudRemap(shape * profScale, covLo, 1.0, 0.0, 1.0), 0.0, 1.0);
  baseD *= smoothstep(0.0, 0.14, profile);
  if (baseD <= 0.002) return 0.0;
  // Dense cores stay solid; open sky already returned early; only the boundary shell erodes. Erosion
  // fades out toward the edge, so the density rises from zero there without a jump.
  float edgeBand = (1.0 - smoothstep(0.16, 0.84, baseD)) * smoothstep(0.0, 0.16, baseD);
  float effDetail = clamp(detailWeight, 0.0, 1.0) * edgeBand;
  if (effDetail > 0.01) {
    float warp = ashfoxPerlin3(ps * 2.3 + vec3(9.4, -3.1, 1.8));
    vec3 ep = ps * 3.15 + vec3(-4.2, 2.6, 8.7) + (warp - 0.5) * 0.62;
    float wFine = ashfoxWorley3(ep);
    // Gate higher-frequency wisps strictly by remaining detail budget to satisfy raymarch Nyquist.
    float fineMix = 0.36 * smoothstep(0.28, 0.88, detailWeight);
    float pFine = 0.5;
    if (fineMix > 0.005) {
      pFine = ashfoxPerlin3(ps * 5.1 + vec3(-2.7, 5.1, -6.3) + (warp - 0.5) * 0.42);
    }
    float erodeField = clamp(mix(wFine, pFine, fineMix), 0.0, 1.0);
    float heightErode = mix(0.64, 1.0, smoothstep(0.0, 0.34, h01));
    // Zero-mean symmetric carving preserves macro coverage across view, light, shadow, and horizon detailWeight.
    float erodeSub = (0.5 - erodeField) * mix(0.68, 0.50, stormDeck) * heightErode * effDetail;
    baseD = clamp(ashfoxCloudRemap(baseD, erodeSub, 1.0, 0.0, 1.0), 0.0, 1.0);
  }
  return baseD * optDensity;
}

// Camera-relative spherical shell altitude matching ashfoxCloudShellSpan everywhere in the world.
float ashfoxCloudShellAlt(vec3 worldP, vec3 camPos) {
  return length(vec3(worldP.x - camPos.x, worldP.y + 18000.0, worldP.z - camPos.z)) - 18000.0;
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

// The droplets of a cloud: asymmetry of their scattering, taken as lossless.
const float ASHFOX_CLOUD_ASYMMETRY = 0.85;

// Light left at optical depth t of a column of depth a, by conservative two-stream transfer. At
// t = a it is all that passes the column: the light on the ground under it.
float ashfoxCloudDiffuse(float t, float a) {
  float back = 1.0 - ASHFOX_CLOUD_ASYMMETRY;
  return (1.0 + 1.5 * back * (a - t)) / (1.0 + 0.75 * back * a);
}

// Shared effective cloud deck parameters: (effCover, effDensity, effContrast, slabThickM).
vec4 ashfoxCloudLayerState(
  float coverage,
  float density,
  float contrast,
  float storm
) {
  float s = clamp(storm, 0.0, 1.0);
  float cov0 = clamp(coverage, 0.0, 1.0);
  float effCover = mix(cov0, max(cov0, 0.88), s);
  float effDensity = max(density, 0.0) * (1.0 + s * 0.45);
  float effContrast = max(contrast, 0.0) * (1.0 + s * 0.55);
  float slabThick = mix(145.0, 290.0, effCover);
  return vec4(effCover, effDensity, effContrast, slabThick);
}

// Shared horizontal cloud-lobe scale so sky puffs and land/water shadows align at world scale.
float ashfoxCloudInvScale(float slabThick) {
  return 1.0 / max(slabThick * 1.05, 160.0);
}

// Shared world-anchored wind advection offset used identically by sky, terrain, water, and shafts.
vec3 ashfoxCloudWindOffset(float time, vec2 windDir, float windSpeed, float slabThick) {
  float invScale = ashfoxCloudInvScale(slabThick);
  vec2 wDir = vec2(0.9207, 0.3902);
  if (length(windDir) > 0.001) {
    wDir = normalize(windDir);
  }
  return vec3(wDir.x, 0.06, wDir.y) * (time * max(windSpeed, 0.0) * invScale);
}

// Indirect overcast hemisphere blend factor (NOT used for direct sun visibility).
float ashfoxCloudOvercastFactor(float coverage, float density, float contrast) {
  float cov = clamp(coverage, 0.0, 1.0);
  float dens = max(density, 0.0);
  if (cov <= 0.001 || dens <= 0.001) return 0.0;
  float covWeight = smoothstep(0.35, 0.90, cov);
  if (covWeight <= 0.0) return 0.0;
  float beerK = 1.75 + 0.72 * max(contrast, 0.0);
  return clamp(1.0 - exp(-covWeight * dens * beerK), 0.0, 1.0);
}

// Integrates solar optical depth through the exact same world-space 3D cloud volume as the sky.
float ashfoxCloudOpticalDepth(
  vec3 worldPos,
  vec3 sunDir,
  float altitude,
  float coverage,
  float density,
  float contrast,
  float storm,
  float time,
  vec2 windDir,
  float windSpeed,
  int lightSteps
) {
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001 || lightSteps <= 0) {
    return 0.0;
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, storm);
  float effCover = layer.x;
  float effDensity = layer.y;
  float slabThick = layer.w;
  float baseAlt = clamp(altitude, 90.0, 900.0);
  if (worldPos.y >= baseAlt + slabThick) return 0.0;
  float stormDeck = smoothstep(0.66, 0.96, effCover);
  float sy = max(sunDir.y, 0.08);
  vec3 rayDir = vec3(sunDir.x, sy, sunDir.z);
  float dirLen = length(rayDir);
  rayDir = ((dirLen > 0.0001) ? (rayDir / max(dirLen, 0.0001)) : (vec3(0.0, 1.0, 0.0)));
  float tEnter = max(0.0, (baseAlt - worldPos.y) / max(rayDir.y, 0.08));
  float marchLen = min(slabThick / max(rayDir.y, 0.16), 900.0);
  int steps = ((lightSteps > 6) ? (6) : (lightSteps));
  float stepLen = marchLen / float(steps);
  float invScale = ashfoxCloudInvScale(slabThick);
  vec3 windOffset = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  float sigmaEff = ashfoxCloudEffectiveSigma(stormDeck, layer.z);
  float od = 0.0;
  for (int i = 0; i < 6; i++) {
    if (i >= steps) break;
    float t = tEnter + (float(i) + 0.5) * stepLen;
    vec3 wp = worldPos + rayDir * t;
    float h01 = clamp((wp.y - baseAlt) / slabThick, 0.0, 1.0);
    od += ashfoxSampleCloudDensity(wp * invScale + windOffset, h01, effCover, effDensity, stormDeck, 0.55) * (stepLen * sigmaEff);
  }
  return max(od, 0.0);
}

// Converts integrated solar optical depth (already contrast-weighted) into bounded direct transmittance.
float ashfoxCloudTransmittanceFromDepth(float opticalDepth, float contrast, float sunY) {
  if (opticalDepth <= 0.0001 || sunY <= 0.004) return 1.0;
  float horizonFade = smoothstep(0.004, 0.10, sunY);
  return mix(1.0, clamp(exp(-opticalDepth), 0.0, 1.0), horizonFade);
}

// Direct world-space cloud shadow transmittance toward sunDir (no 2D plane approximations).
float ashfoxCloudTransmittance(
  vec3 worldPos,
  vec3 sunDir,
  float altitude,
  float coverage,
  float density,
  float contrast,
  float storm,
  float time,
  vec2 windDir,
  float windSpeed,
  int lightSteps
) {
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001 || lightSteps <= 0) {
    return 1.0;
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, storm);
  float od = ashfoxCloudOpticalDepth(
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

// The clouds' ground shadow from the baked, texel-snapped transmittance field along sunDir; 1 where
// none is baked. Terrain and shafts read only this, so their programs carry no noise sampler.
float ashfoxCloudFieldShadow(
  sampler2D fieldTex,
  vec4 fieldWindow,
  float fieldReady,
  vec3 worldPos,
  vec3 sunDir,
  float altitude,
  float coverage,
  float density,
  float contrast,
  float storm
) {
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001 ||
      fieldReady <= 0.5 || fieldWindow.z <= 0.00001) {
    return 1.0;
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, storm);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  if (worldPos.y >= baseAlt + layer.w) {
    return 1.0;
  }
  float sy = max(sunDir.y, 0.08);
  float tBase = max(0.0, (baseAlt - worldPos.y) / sy);
  vec2 hitXZ = worldPos.xz + sunDir.xz * tBase;
  vec2 uv = (hitXZ - fieldWindow.xy) * fieldWindow.z + 0.5;
  float edgeDist = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
  if (edgeDist <= 0.0) return 1.0;
#if defined(__VERSION__) && __VERSION__ >= 300
  float fieldT = texture(fieldTex, clamp(uv, vec2(0.002), vec2(0.998))).r;
#else
  float fieldT = texture2D(fieldTex, clamp(uv, vec2(0.002), vec2(0.998))).r;
#endif
  return mix(1.0, fieldT, smoothstep(0.0, 0.06, edgeDist));
}

// For water that may be mounted without the atmosphere that bakes the field: the field when there
// is one, otherwise the same 3D volume march.
float ashfoxSampleCloudTransmittanceField(
  sampler2D fieldTex,
  vec4 fieldWindow,
  float fieldReady,
  vec3 worldPos,
  vec3 sunDir,
  float altitude,
  float coverage,
  float density,
  float contrast,
  float storm,
  float time,
  vec2 windDir,
  float windSpeed
) {
  if (fieldReady > 0.5 && fieldWindow.z > 0.00001) {
    return ashfoxCloudFieldShadow(fieldTex, fieldWindow, fieldReady, worldPos, sunDir, altitude,
      coverage, density, contrast, storm);
  }
  return ashfoxCloudTransmittance(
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
    4
  );
}
