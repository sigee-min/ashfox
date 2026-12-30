// Put the horizon on texel axes so filtering the shell boundary cannot staircase.
// Fold the extra texel on each side through its paired edge.
vec2 ashfoxSkyFold(vec2 p) {
  vec2 side = vec2(ashfoxSelect(p.x < 0.0, -1.0, 1.0), ashfoxSelect(p.y < 0.0, -1.0, 1.0));
  return (vec2(1.0, 1.0) - abs(p.yx)) * side;
}

vec2 ashfoxSkyUv(vec3 dir) {
  vec2 p = dir.yx / (abs(dir.x) + abs(dir.y) + abs(dir.z));
  if (dir.z < 0.0) p = ashfoxSkyFold(p);
  return (p * 512.0 + vec2(513.0, 513.0)) / 1026.0;
}

vec3 ashfoxSkyDirection(vec2 pixel) {
  vec2 p = (pixel - vec2(513.0, 513.0)) / 512.0;
  if (abs(p.x) > 1.0) p = vec2(2.0 * sign(p.x) - p.x, -p.y);
  if (abs(p.y) > 1.0) p = vec2(-p.x, 2.0 * sign(p.y) - p.y);
  float h = 1.0 - abs(p.x) - abs(p.y);
  if (h < 0.0) p = ashfoxSkyFold(p);
  return normalize(vec3(p.y, p.x, h));
}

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

// Integrate from the lower endpoint so the exponential never grows on descending rays.
float ashfoxCloudAerialTrans(float segT, float fogRho, float fogLo, float fogK, float mu) {
  if (fogRho <= 0.0) return 1.0;
  float bottom = fogLo + min(mu, 0.0) * segT;
  float levelDistance = clamp(-bottom / max(abs(mu), 0.000001), 0.0, segT);
  float slope = segT - levelDistance;
  float x = fogK * abs(mu) * slope;
  float mean = ashfoxSelect(x > 0.001, (1.0 - exp(-x)) / max(x, 0.001), 1.0 - 0.5 * x + x * x * 0.1666667);
  float od = fogRho * (levelDistance + slope * exp(-fogK * max(bottom, 0.0)) * mean);
  return exp(-min(od, 40.0));
}

// Evaluates single-sample cloud radiance from resolved diffuse sky scatter and altitude-dependent
// direct solar visibility along the continuous solar direction (no fixed floors).
vec3 ashfoxEvalCloudLit(
  vec3 baseSampleP,
  vec3 stepSampleP,
  float relR2,
  float relDotL,
  float hM,
  float lDetail,
  float lightDirY,
  float baseAlt,
  float slabThick,
  float invSlabThick,
  float cov,
  float optDensity,
  float stormDeck,
  float sigmaEff,
  int lSteps,
  float p0,
  float p1,
  float p2,
  vec3 skyDiffuse,
  bool sunActive,
  vec3 directNormal,
  vec3 sunVisParams
) {
  // A conservative scattering layer redistributes the diffuse field.
  // Extinguish the directional background, not the weathered mean twice.
  if (!sunActive) return skyDiffuse;
  vec3 sunRad = directNormal;
  if (sunVisParams.x < 0.9999) {
    sunRad *= ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad(max(hM, 0.0) * 0.001), sunVisParams.z);
  }
  if (max(sunRad.r, max(sunRad.g, sunRad.b)) <= 0.0001) return skyDiffuse;
  float odLight = 0.0;
  float lPrev = 0.0;
  float lDist = slabThick * 0.12;
  for (int l = 0; l < 4; l++) {
    if (l >= lSteps || odLight >= 20.0) break;
    float lMid = 0.5 * (lPrev + lDist);
    float rawLh = (sqrt(max(relR2 + relDotL * lMid + lMid * lMid, 0.0)) - 18000.0 - baseAlt) * invSlabThick;
    if (rawLh >= 1.0 && lightDirY > 0.0) break;
    if (rawLh <= 0.0 && lightDirY < 0.0) break;
    if (rawLh > 0.0 && rawLh < 1.0) {
      odLight += ashfoxSampleCloudDensity(baseSampleP + stepSampleP * lMid, rawLh, cov, optDensity, stormDeck, lDetail) * ((lDist - lPrev) * sigmaEff);
    }
    lPrev = lDist;
    lDist *= 1.95;
  }
  // Energy-bounded 3-order Beer-Lambert multiple scattering (weights 1, 0.5, 0.25 normalized by 1.75).
  float ms = (exp(-odLight) * p0 + 0.50 * exp(-odLight * 0.45) * p1 + 0.25 * exp(-odLight * 0.2025) * p2) * 0.5714286;
  // Direct-normal lux already includes the atmospheric path. The phases are
  // relative to isotropic scattering. A diffuse white face returns E / pi.
  return skyDiffuse + sunRad * (ms / 3.141592653589793);
}

// The largest error the early end of the march may add, in linear scene radiance.
const float ASHFOX_CLOUD_STOP_ERROR = 0.002;

// Shared volumetric cloud march using precomputed slab solar visibility.
vec4 ashfoxEvalCloudTransportSlab(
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
  float aerialDensity,
  float aerialFalloff,
  float aerialRefY,
  vec3 sunVisParams,
  vec3 sunDisc
) {
  float optDensity = max(density, 0.0);
  if (coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4(0.0);
  }
  int steps = min(viewSteps, 128);
  int lSteps = ashfoxSelect(lightSteps > 4, 4, ashfoxSelect(lightSteps < 1, 1, lightSteps));
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, 0.0);
  float cov = layer.x;
  float stormDeck = smoothstep(0.66, 0.96, cov);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  float slabThick = layer.w;
  float invSlabThick = 1.0 / slabThick;
  vec2 span = ashfoxCloudShellSpan(dir.y, camPos.y, baseAlt, slabThick);
  float marchLen = span.y - span.x;
  if (marchLen <= 1.0) return vec4(0.0);
  float invScale = ashfoxCloudInvScale(slabThick);
  float sigmaEff = ashfoxCloudEffectiveSigma(stormDeck, layer.z);
  // Keep the full erosion bandwidth up close and sample dense decks more finely.
  float sigmaRef = max(optDensity * sigmaEff, 0.01);
  float cell = clamp(0.008 / sigmaRef, 0.055, 0.09) / invScale;
  // Keep adjacent rays on the same camera-centred shells. Restarting the grid
  // at each ray's slab entry drags the samples sideways across thin cloud rims.
  // Below the deck the flat slab bounds the exit/entry ratio. Limit spacing
  // growth within one cell of entry without moving the ray origin.
  float clearance = max(max(baseAlt - camPos.y, camPos.y - baseAlt - slabThick), cell);
  float logStep = log(1.0 + slabThick / clearance) / float(steps);
  float growth = exp(logStep);
  float pivot = cell / (growth - 1.0);
  float nextT = pivot + ceil((span.x - pivot) / cell) * cell;
  if (span.x == 0.0) {
    nextT = 0.0;
  } else if (span.x > pivot) {
    nextT = pivot * exp(ceil(log(span.x / pivot) / logStep) * logStep);
  }
  vec3 lightDir = vec3(0.0, 1.0, 0.0);
  if (length(sunDir) > 0.0001) {
    lightDir = normalize(sunDir);
  }
  bool sunActive = sunVisParams.y > 0.0001;
  float p0 = 0.0;
  float p1 = 0.0;
  float p2 = 0.0;
  float twoCosTheta = 0.0;
  if (sunActive) {
    float cosTheta = clamp(dot(dir, lightDir), -1.0, 1.0);
    twoCosTheta = 2.0 * dot(dir, lightDir);
    // Precompute normalized dual-HG phase for 3 bounded scattering orders (decreasing anisotropy).
    p0 = min(12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78, -0.32, 0.68), 3.6);
    p1 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.48, -0.32 * 0.48, 0.68);
    p2 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.2304, -0.32 * 0.2304, 0.68);
  }

  vec3 windOffset = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  vec3 camSampleP = camPos * invScale + windOffset;
  vec3 dirSampleP = dir * invScale;
  vec3 stepSampleP = lightDir * invScale;
  float rCam = 18000.0 + camPos.y;
  float rCam2 = rCam * rCam;
  float twoRCamMu = 2.0 * rCam * dir.y;
  float twoRCamLightY = 2.0 * rCam * lightDir.y;
  float fogRho = max(aerialDensity, 0.0);
  float fogK = max(aerialFalloff, 0.0);
  float fogLo = camPos.y - aerialRefY;
  // Single density and light call sites keep shader IR compact for software LLVM JIT without altering output.
  float trans = 1.0;
  // The transmittance at which light is no longer gathered; past it only the density is read, and
  // what was gathered stands for the whole of the opacity. The march ends once what is left of the
  // radiance behind the ray is within the stop error, so only a ray at the sun reads far past it.
  vec3 behind = skyScatter + sunDisc;
  float stopTrans = ASHFOX_CLOUD_STOP_ERROR / max(1.0, max(behind.r, max(behind.g, behind.b)));
  float cut = 1.0;
  vec3 scatter = ashfoxVec3(0.0);
  float prevT = span.x;
  for (int i = 0; i < 128; i++) {
    if (trans < stopTrans || i >= steps || nextT >= span.y) break;
    float t = nextT;
    nextT = max(t + cell, t * growth);
    // Half intervals meet at each tap. Inside the deck the first tap is at the eye.
    float width = 0.5 * (min(nextT, span.y) - prevT);
    prevT = t;
    float relR2 = max(rCam2 + (twoRCamMu + t) * t, 0.0);
    float hM = sqrt(relR2) - 18000.0;
    float h01 = clamp((hM - baseAlt) * invSlabThick, 0.0, 1.0);
    // Keep foreground/midground hero clouds crisply carved while suppressing far horizon shimmer and step slicing.
    float nyquistWeight = 1.0 - smoothstep(0.09, 0.24, max(cell, t * (growth - 1.0)) * invScale);
    float detailWeight = (1.0 - smoothstep(850.0, 2200.0, t)) * nyquistWeight;
    vec3 sampleP = camSampleP + dirSampleP * t;
    float d = ashfoxSampleCloudDensity(sampleP, h01, cov, optDensity, stormDeck, detailWeight);
    if (d <= 0.002) continue;
    float stepTrans = exp(-d * width * sigmaEff);
    if (cut == 1.0) {
      float tAtmo = ashfoxCloudAerialTrans(t, fogRho, fogLo, fogK, dir.y);
      vec3 sampleCol = skyScatter;
      if (tAtmo > 0.0001) {
        sampleCol = ashfoxEvalCloudLit(sampleP, stepSampleP, relR2, twoCosTheta * t + twoRCamLightY, hM, detailWeight * 0.55, lightDir.y, baseAlt, slabThick, invSlabThick, cov, optDensity, stormDeck, sigmaEff, lSteps, p0, p1, p2, skyDiffuse, sunActive, sunColor, sunVisParams);
      }
      scatter += trans * mix(skyScatter, sampleCol, tAtmo) * (1.0 - stepTrans);
    }
    trans *= stepTrans;
    if (cut == 1.0 && trans < ASHFOX_CLOUD_STOP_ERROR) cut = trans;
  }
  if (cut < 1.0) {
    scatter *= (1.0 - trans) / (1.0 - cut);
  }

  return vec4(scatter, clamp(1.0 - trans, 0.0, 1.0));
}

// Canonical world-anchored 3D volumetric cloud transport using deterministic bounded stratification,
// distance-aligned trapezoidal integration, altitude-dependent solar visibility,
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
  float aerialRefY,
  int sunSamples
) {
  float optDensity = max(density, 0.0);
  if (coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4(0.0);
  }
  vec4 layer = ashfoxCloudLayerState(coverage, density, contrast, 0.0);
  float baseAlt = clamp(altitude, 90.0, 900.0);
  float slabThick = layer.w;
  float sy = 1.0;
  if (length(sunDir) > 0.0001) {
    sy = sunDir.y / length(sunDir);
  }
  float sunEl = asin(clamp(sy, -1.0, 1.0));
  float visLo = ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad(baseAlt * 0.001), sunEl);
  float visHi = ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad((baseAlt + slabThick) * 0.001), sunEl);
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
    vec3(visLo, visHi, sunEl),
    ashfoxEvalSunDisc(dir, sunDir, sunColor, ashfoxSunDiscTerms(sunDir, mieHalo, sunSamples))
  );
}

// Preserves the canonical volume entry while delegating directly to the single transport path.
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
  int sunSamples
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
    0.0,
    sunSamples
  );
}

// Preserves the canonical layer entry while delegating directly to the 3D volume transport.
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
  float time,
  int sunSamples
) {
  int viewSteps = ashfoxSelect(layerCount >= 3, 32, ashfoxSelect(layerCount >= 2, 22, ashfoxSelect(layerCount >= 1, 14, 0)));
  int lightSteps = ashfoxSelect(layerCount >= 2, 4, 3);
  return ashfoxEvalCloudVolume(
    viewSteps,
    lightSteps,
    ashfoxVec3(0.0),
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
    sunSamples
  );
}
