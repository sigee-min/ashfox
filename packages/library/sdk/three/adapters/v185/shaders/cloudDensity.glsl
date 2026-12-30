// Canonical world-space 3D cloud density, wind advection, shell geometry, and optical depth
// transport shared across sky dome, terrain CSM shadows, water direct lighting, and light shafts.
// Pure kernels are generated from packages/library/sdk/shader-core/cloudDensity.core.glsl.

// @ashfox:generated-start cloudDensity
// Generated from packages/library/sdk/shader-core/cloudDensity.core.glsl (glsl); do not edit.
// Deterministic 3D hash-without-sine for cross-GPU identical gradient Perlin and Worley fields.
vec3 ashfoxHash33(vec3 p) {
  vec3 q = fract(p * vec3(0.1031, 0.1030, 0.0973));
  q += dot(q, q.yxz + 33.33);
  return fract((q.xxy + q.yxx) * q.zyx);
}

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

// Smooth 3D gradient Perlin noise in [0, 1] (zero 2D slice banding).
// Loops the 2 Z-slices (4 hash call sites vs 8 unrolled) to keep LLVM JIT compact across all callers.
float ashfoxPerlin3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float sum = 0.0;
  for (int z = 0; z < 2; z++) {
    float fz = float(z);
    float wz = ((z == 0) ? (1.0 - u.z) : (u.z));
    vec3 c0 = vec3(0.0, 0.0, fz);
    vec3 c1 = vec3(1.0, 0.0, fz);
    vec3 c2 = vec3(0.0, 1.0, fz);
    vec3 c3 = vec3(1.0, 1.0, fz);
    float a = mix(
      dot(ashfoxHash33(i + c0) * 2.0 - 1.0, f - c0),
      dot(ashfoxHash33(i + c1) * 2.0 - 1.0, f - c1),
      u.x
    );
    float b = mix(
      dot(ashfoxHash33(i + c2) * 2.0 - 1.0, f - c2),
      dot(ashfoxHash33(i + c3) * 2.0 - 1.0, f - c3),
      u.x
    );
    sum += mix(a, b, u.y) * wz;
  }
  return sum * 0.5 + 0.5;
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

// Exact nearest-octant-first 3D Worley F1 cellular noise in [0, 1].
// Iterates each axis in (0, +1, -1) order where 0 < dn2 <= df2 monotonically, so exact
// lower-bound breaks skip entire slices/rows with a single hash call site for fast LLVM JIT.
float ashfoxWorley3(vec3 p) {
  vec3 cell = floor(p);
  vec3 f = fract(p);
  vec3 base = 0.075 - f;
  vec3 nearMask = step(vec3(0.5), f);
  vec3 s = nearMask * 2.0 - 1.0;
  vec3 dNear = mix(f + 0.075, 1.075 - f, nearMask);
  vec3 dFar = mix(1.075 - f, f + 0.075, nearMask);
  vec3 dn2 = dNear * dNear;
  vec3 df2 = dFar * dFar;
  float minD2 = 1.0;
  for (int az = 0; az < 3; az++) {
    float dz = ((az == 0) ? (0.0) : (((az == 1) ? (dn2.z) : (df2.z))));
    if (dz >= minD2) break;
    float oz = ((az == 2) ? (-1.0) : (float(az))) * s.z;
    for (int ay = 0; ay < 3; ay++) {
      float dyz = dz + ((ay == 0) ? (0.0) : (((ay == 1) ? (dn2.y) : (df2.y))));
      if (dyz >= minD2) break;
      float oy = ((ay == 2) ? (-1.0) : (float(ay))) * s.y;
      for (int ax = 0; ax < 3; ax++) {
        float dxyz = dyz + ((ax == 0) ? (0.0) : (((ax == 1) ? (dn2.x) : (df2.x))));
        if (dxyz >= minD2) break;
        vec3 off = vec3(((ax == 2) ? (-1.0) : (float(ax))) * s.x, oy, oz);
        vec3 pt = off + ashfoxHash33(cell + off) * 0.85 + base;
        minD2 = min(minD2, dot(pt, pt));
      }
    }
  }
  return clamp(1.0 - sqrt(minD2), 0.0, 1.0);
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
  vec3 ps = p * vec3(1.0, 0.80, 1.0);
  float cov = clamp(coverage, 0.0, 1.0);
  float covLo = mix(0.82, 0.26, cov);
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
  float origin = rPlanet + camY;
  float inner = rPlanet + baseAlt;
  float outer = inner + slabThick;
  float along = origin * clamp(dirY, -1.0, 1.0);
  // Form the squared-radius differences before adding the planet radius to the heights.
  float innerGap = (baseAlt - camY) * (inner + origin);
  float outerGap = (baseAlt + slabThick - camY) * (outer + origin);
  float innerDisc = along * along + innerGap;
  float outerDisc = along * along + outerGap;
  if (outerDisc <= 0.0 || (outerGap <= 0.0 && along >= 0.0)) return vec2(0.0, 0.0);
  // Rationalize the near root to avoid cancellation at either shell boundary.
  float entry = 0.0;
  float leave = sqrt(outerDisc) - along;
  if (outerGap < 0.0) entry = -outerGap / leave;
  if (along > 0.0) leave = outerGap / (sqrt(outerDisc) + along);
  if (innerGap > 0.0) {
    if (along < 0.0) return vec2(0.0, 0.0);
    entry = innerGap / (sqrt(innerDisc) + along);
  } else if (along < 0.0 && innerDisc > 0.0) {
    leave = -innerGap / (sqrt(innerDisc) - along);
  }
  return vec2(entry, min(leave, entry + 1800.0));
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

// Samples the bounded, texel-snapped world-space cloud transmittance field along sunDir.
// Falls back to the exact same 3D volume march when no cached field texture is bound.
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
  if (sunDir.y <= 0.004 || coverage <= 0.001 || density <= 0.001) {
    return 1.0;
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, storm);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  if (worldPos.y >= baseAlt + layer.w) {
    return 1.0;
  }
  if (fieldReady > 0.5 && fieldWindow.z > 0.00001) {
    float sy = max(sunDir.y, 0.08);
    float tBase = max(0.0, (baseAlt - worldPos.y) / sy);
    vec2 hitXZ = worldPos.xz + sunDir.xz * tBase;
    vec2 uv = (hitXZ - fieldWindow.xy) * fieldWindow.z + 0.5;
    float edgeDist = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    if (edgeDist > 0.0) {
#if defined(__VERSION__) && __VERSION__ >= 300
      float fieldT = texture(fieldTex, clamp(uv, vec2(0.002), vec2(0.998))).r;
#else
      float fieldT = texture2D(fieldTex, clamp(uv, vec2(0.002), vec2(0.998))).r;
#endif
      float edgeFade = smoothstep(0.0, 0.06, edgeDist);
      return mix(1.0, fieldT, edgeFade);
    }
    return 1.0;
  }
#ifdef ASHFOX_CSM_PCSS
  // The sun pass bakes the field before opaque draws whenever clouds attenuate sunlight.
  return 1.0;
#else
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
#endif
}
