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

// Phase function with isotropic = 1, c = cosine of view ray and sun.
float ashfoxCloudPhase(float g, float c) {
  float d = 1.0 + g * g - 2.0 * g * c;
  return (1.0 - g * g) / (d * sqrt(d));
}

// The first three scattering orders toward the view. The first is the droplets' measured phase
// function, by the fit of Jendersie and d'Eon 2023 (doi 10.1145/3587421.3595409) at their diameter.
vec3 ashfoxCloudPhases(float c) {
  const float diameter = 10.0;
  float gHg = exp(-0.09905673 / (diameter - 1.67154));
  float gD = exp(-2.20679 / (diameter + 3.91029) - 0.428934);
  float alpha = exp(3.62489 - 8.29288 / (diameter + 5.52825));
  float weight = exp(-0.599085 / (diameter - 0.641583) - 0.665888);
  float broad = ashfoxCloudPhase(gD, c) * (1.0 + alpha * c * c) / (1.0 + alpha * (1.0 + 2.0 * gD * gD) / 3.0);
  float g2 = ASHFOX_CLOUD_ASYMMETRY * ASHFOX_CLOUD_ASYMMETRY;
  return vec3(mix(ashfoxCloudPhase(gHg, c), broad, weight), ashfoxCloudPhase(g2, c), ashfoxCloudPhase(g2 * ASHFOX_CLOUD_ASYMMETRY, c));
}

// The sun's light a cloud sample sends toward the view: the orders still beamed, and the rest as
// diffuse light. sunDepth is the optical depth toward the sun, columnDepth that of the whole column.
vec3 ashfoxCloudSunLight(vec3 sunRad, vec3 phases, float sunDepth, float columnDepth) {
  float t = sunDepth;
  float e = exp(-t);
  float beamed = e * (phases.x + t * phases.y + 0.5 * t * t * phases.z);
  float spread = 2.0 * max(ashfoxCloudDiffuse(t, max(columnDepth, t)) - e * (1.0 + t + 0.5 * t * t), 0.0);
  return sunRad * (beamed + spread);
}

// The sky's and the ground's light on the same sample, over the vertical depth of its column.
vec3 ashfoxCloudSkyLight(vec3 skyDiffuse, vec3 ground, float sunDirY, float sunDepth, float columnDepth) {
  float rise = max(sunDirY, 0.0);
  float u = sunDepth * rise;
  float w = max(columnDepth, sunDepth) * rise;
  return 0.5 * (skyDiffuse * ashfoxCloudDiffuse(u, w) + ground * (ashfoxCloudDiffuse(w, w) * ashfoxCloudDiffuse(w - u, w)));
}

// Evaluates hoisted closed-form exponential height-fog transmittance for upward cloud rays (dir.y > 0).
float ashfoxCloudAerialTrans(float segT, float fogRho, float fogTCross, float fogKd, float fogInvKd, float fogExpH0) {
  if (fogRho <= 0.0) return 1.0;
  float od = fogRho * min(segT, fogTCross);
  float s = segT - fogTCross;
  if (s > 0.0) {
    float x = fogKd * s;
    float hTerm = ashfoxSelect(x > 0.001, (1.0 - exp(-x)) * fogInvKd, s * (1.0 - 0.5 * x + x * x * 0.1666667));
    od += fogExpH0 * hTerm;
  }
  return exp(-min(od, 40.0));
}

// Evaluates single-sample cloud radiance from resolved diffuse sky scatter and slab-interpolated
// direct solar visibility/transmittance along the continuous solar direction (no fixed floors).
vec3 ashfoxEvalCloudLit(
  vec3 baseSampleP,
  vec3 stepSampleP,
  float relR2,
  float relDotL,
  float hM,
  float h01,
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
  float backMask,
  vec3 skyDiffuse,
  float ambLo,
  float skyOccScale,
  bool sunActive,
  vec3 sunC0,
  vec3 sunC1,
  vec3 sunC2,
  vec3 sunVisParams
) {
  // Diffuse sky scatter occluded by overlying slab optical depth (no artificial brightness floor).
  float ambAtten = mix(ambLo, 1.0, smoothstep(0.06, 0.88, h01));
  float skyOcc = ashfoxSelect(stormDeck > 0.0001, mix(1.0, exp(skyOccScale * (1.0 - smoothstep(0.04, 0.92, h01))), stormDeck), 1.0);
  vec3 ambRad = skyDiffuse * (ambAtten * skyOcc);
  if (!sunActive) return ambRad;
  vec3 sunRad = max(sunC0 + h01 * (sunC1 + h01 * sunC2), ashfoxVec3(0.0));
  if (sunVisParams.x < 0.9999) {
    sunRad *= ashfoxSolarDiskVisFromDip(ashfoxHorizonDipRad(max(hM, 0.0) * 0.001), sunVisParams.z);
  }
  if (max(sunRad.r, max(sunRad.g, sunRad.b)) <= 0.0001) return ambRad;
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
  // Bounded Beer-Powder in [0.34, 1.0], fading off in forward scatter to preserve silver rims.
  float powder = mix(1.0, mix(0.34, 1.0, 1.0 - exp(-2.0 * odLight)), backMask * 0.62);
  return ambRad + sunRad * (ms * powder);
}

// The largest error the early end of the march may add, in linear scene radiance.
const float ASHFOX_CLOUD_STOP_ERROR = 0.002;

// Shared volumetric cloud march using precomputed slab solar transmittance (zero per-sample sun OD).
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
  vec3 sunOdLo,
  vec3 sunOdMid,
  vec3 sunOdHi,
  vec3 sunVisParams,
  vec3 sunDisc
) {
  float optDensity = max(density, 0.0);
  if (dir.y <= 0.008 || coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
    return vec4(0.0);
  }
  int maxTotal = ashfoxSelect(viewSteps > 128, 128, viewSteps);
  int refineBudget = ashfoxSelect(maxTotal >= 72, 4, ashfoxSelect(maxTotal >= 40, 3, 2));
  int maxBase = ashfoxSelect(maxTotal > refineBudget, maxTotal - refineBudget, 1);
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
  // Optical-depth-aware footprint spacing: keep dense storm decks at full 0.055-cell resolution
  // while scaling optically thinner fair skies cleanly inside [0.055, 0.120] within maxBase.
  float sigmaRef = max(optDensity * sigmaEff, 0.01);
  float effCell = clamp(0.008 / sigmaRef, 0.055, 0.120);
  float footprintSteps = ceil(marchLen * invScale / effCell);
  int steps = int(clamp(footprintSteps, float(min(14, maxBase)), float(maxBase)));
  float stepLen = marchLen / float(steps);
  vec3 lightDir = vec3(0.0, 1.0, 0.0);
  if (length(sunDir) > 0.0001) {
    lightDir = normalize(sunDir);
  }
  bool sunActive = sunVisParams.y > 0.0001;
  float p0 = 0.0;
  float p1 = 0.0;
  float p2 = 0.0;
  float backMask = 0.0;
  float twoCosTheta = 0.0;
  vec3 sunC0 = ashfoxVec3(0.0);
  vec3 sunC1 = ashfoxVec3(0.0);
  vec3 sunC2 = ashfoxVec3(0.0);
  if (sunActive) {
    float cosTheta = clamp(dot(dir, lightDir), -1.0, 1.0);
    twoCosTheta = 2.0 * dot(dir, lightDir);
    // Precompute normalized dual-HG phase for 3 bounded scattering orders (decreasing anisotropy).
    p0 = min(12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78, -0.32, 0.68), 3.6);
    p1 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.48, -0.32 * 0.48, 0.68);
    p2 = 12.566370614359172 * ashfoxCloudDualHg(cosTheta, 0.78 * 0.2304, -0.32 * 0.2304, 0.68);
    backMask = smoothstep(0.45, -0.35, cosTheta);
    vec3 sunScale = sunColor * (1.50 * mix(1.0, 0.72, stormDeck));
    sunC0 = sunOdLo * sunScale;
    sunC1 = (-3.0 * sunOdLo + 4.0 * sunOdMid - sunOdHi) * sunScale;
    sunC2 = (2.0 * (sunOdLo - 2.0 * sunOdMid + sunOdHi)) * sunScale;
  }
  float ambLo = mix(0.34, 0.16, stormDeck);
  float skyOccScale = ashfoxSelect(stormDeck > 0.0001, -optDensity * sigmaEff * slabThick * 0.085, 0.0);

  vec3 windOffset = ashfoxCloudWindOffset(time, windDir, windSpeed, slabThick);
  vec3 camSampleP = camPos * invScale + windOffset;
  vec3 dirSampleP = dir * invScale;
  vec3 stepSampleP = lightDir * invScale;
  float rCam = 18000.0 + camPos.y;
  float rCam2 = rCam * rCam;
  float twoRCamMu = 2.0 * rCam * dir.y;
  float twoRCamLightY = 2.0 * rCam * lightDir.y;
  // Hoist closed-form aerial height-fog invariants (dir.y > 0.008 guarantees upward rays).
  float fogRho = max(aerialDensity, 0.0);
  float fogK = max(aerialFalloff, 0.0);
  float fogLo = camPos.y - aerialRefY;
  float fogTCross = ashfoxSelect(fogLo < 0.0, -fogLo / dir.y, 0.0);
  float fogKd = fogK * dir.y;
  float fogInvKd = ashfoxSelect(fogKd > 0.000001, 1.0 / max(fogKd, 0.000001), 0.0);
  float fogExpH0 = ashfoxSelect(fogRho > 0.0, fogRho * exp(-fogK * max(fogLo, 0.0)), 0.0);
  // Nyquist band-limit derived from ray step length in noise-space units so grazing rays never slice.
  float nyquistWeight = 1.0 - smoothstep(0.09, 0.24, stepLen * invScale);

  // Deterministic even strata with trapezoidal boundary/gradient midpoint refinement (zero jitter, zero skips).
  // Single density and light call sites keep shader IR compact for software LLVM JIT without altering output.
  float trans = 1.0;
  // The transmittance at which light is no longer gathered; past it only the density is read, and
  // what was gathered stands for the whole of the opacity. The march ends once what is left of the
  // radiance behind the ray is within the stop error, so only a ray at the sun reads far past it.
  vec3 behind = skyScatter + sunDisc;
  float stopTrans = ASHFOX_CLOUD_STOP_ERROR / max(1.0, max(behind.r, max(behind.g, behind.b)));
  float cut = 1.0;
  vec3 scatter = ashfoxVec3(0.0);
  float prevD = 0.0;
  vec3 prevCol = ashfoxVec3(0.0);
  float prevT = span.x;
  bool hasPrev = false;
  int i = 0;
  int phase = 0;
  float pendingT = 0.0;
  float pendingD = 0.0;
  for (int iter = 0; iter < 132; iter++) {
    if (trans < stopTrans || (phase == 0 && i >= steps)) break;
    float t = ashfoxSelect(phase == 2, pendingT, ashfoxSelect(phase == 1, 0.5 * (prevT + pendingT), span.x + (float(i) + 0.5) * stepLen));
    if (phase == 0) {
      i += 1;
    }
    float relR2 = max(rCam2 + (twoRCamMu + t) * t, 0.0);
    float hM = sqrt(relR2) - 18000.0;
    float h01 = clamp((hM - baseAlt) * invSlabThick, 0.0, 1.0);
    // Keep foreground/midground hero clouds crisply carved while suppressing far horizon shimmer and step slicing.
    float detailWeight = (1.0 - smoothstep(850.0, 2200.0, t)) * nyquistWeight;
    vec3 sampleP = camSampleP + dirSampleP * t;
    float d = pendingD;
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
      phase = ashfoxSelect(phase == 1, 2, 0);
    }
    float segLen = ashfoxSelect(hasPrev, t - prevT, t - span.x);
    float tau = ashfoxSelect(hasPrev, 0.5 * (prevD + d), 0.5 * d) * segLen * sigmaEff;
    float segT = ashfoxSelect(hasPrev, 0.5 * (prevT + t), t);
    float tAtmo = ashfoxSelect(tau > 0.0001, ashfoxCloudAerialTrans(segT, fogRho, fogTCross, fogKd, fogInvKd, fogExpH0), 1.0);
    vec3 sampleCol = ashfoxVec3(0.0);
    if (d > 0.002 && cut == 1.0) {
      sampleCol = skyScatter;
      if (tAtmo > 0.0001) {
        sampleCol = ashfoxEvalCloudLit(sampleP, stepSampleP, relR2, twoCosTheta * t + twoRCamLightY, hM, h01, detailWeight * 0.55, lightDir.y, baseAlt, slabThick, invSlabThick, cov, optDensity, stormDeck, sigmaEff, lSteps, p0, p1, p2, backMask, skyDiffuse, ambLo, skyOccScale, sunActive, sunC0, sunC1, sunC2, sunVisParams);
      }
    }
    if (tau > 0.0001) {
      float stepTrans = exp(-tau);
      vec3 segCol = ashfoxSelect(hasPrev && prevD > 0.002 && d > 0.002, 0.5 * (prevCol + sampleCol), ashfoxSelect(d > 0.002, sampleCol, prevCol));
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
    float tailLen = max(span.y - prevT, 0.0);
    float tailTau = 0.5 * prevD * tailLen * sigmaEff;
    float tailTrans = exp(-tailTau);
    float segT = prevT + 0.5 * tailLen;
    float tAtmo = ashfoxCloudAerialTrans(segT, fogRho, fogTCross, fogKd, fogInvKd, fogExpH0);
    if (cut == 1.0) {
      scatter += trans * mix(skyScatter, prevCol, tAtmo) * (1.0 - tailTrans);
    }
    trans *= tailTrans;
  }
  if (cut < 1.0) {
    scatter *= (1.0 - trans) / (1.0 - cut);
  }

  return vec4(scatter, clamp(1.0 - trans, 0.0, 1.0));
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
  float aerialRefY,
  int sunSamples
) {
  float optDensity = max(density, 0.0);
  if (dir.y <= 0.008 || coverage <= 0.001 || optDensity <= 0.001 || viewSteps <= 0) {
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
  vec3 odLo = ashfoxVec3(0.0);
  vec3 odMid = ashfoxVec3(0.0);
  vec3 odHi = ashfoxVec3(0.0);
  if (visHi > 0.0001) {
    float refracEl = ASHFOX_HORIZON_REFRAC_RAD * (1.0 - smoothstep(0.0, 0.25, sunEl));
    float betaMExt = 0.00440 * (0.65 + clamp(mieHalo, 0.0, 2.0) * 1.45);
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
