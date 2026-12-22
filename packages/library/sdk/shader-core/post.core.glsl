// Pure math post-processing kernels for Three.js WebGL2.
// Frame contract v1: positive view-space depth (m; <=0 means sky/miss), normalized view normal.

float ashfoxPostLuma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float ashfoxPostLinearizeDepth(float ndcDepth, float nearM, float farM, int convention) {
  if (convention == 3) {
    return max(0.0, ndcDepth);
  }
  if (convention == 2) {
    float zr = clamp(ndcDepth, 1e-6, 1.0);
    return (nearM * farM) / (nearM + zr * (farM - nearM));
  }
  float z = (convention == 0) ? (ndcDepth * 2.0 - 1.0) : ndcDepth;
  float denom = (convention == 0)
    ? (farM + nearM - z * (farM - nearM))
    : (farM - z * (farM - nearM));
  if (abs(denom) < 1e-6) {
    return farM;
  }
  return (convention == 0) ? (2.0 * nearM * farM) / denom : (nearM * farM) / denom;
}

vec3 ashfoxPostReconstructViewPos(vec2 uv, float viewDepthM, mat4 invProj) {
  vec4 clip = vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  vec4 view = ashfoxMulMat4Vec4(invProj, clip);
  vec3 dir = view.xyz / max(abs(view.w), 1e-6);
  float scale = viewDepthM / max(abs(dir.z), 1e-6);
  return dir * scale;
}

vec3 ashfoxPostSafeNormalize(vec3 v) {
  float lenSq = dot(v, v);
  return lenSq > 1e-8 ? v * inversesqrt(lenSq) : vec3(0.0, 0.0, 1.0);
}

float ashfoxPostGtaoFalloff(float distM, float radiusM) {
  float start = radiusM * 0.6;
  return saturate((radiusM - distM) / max(radiusM - start, 1e-4));
}

float ashfoxPostGtaoSliceOccl(vec3 viewDir, vec3 delta, float radiusM, float bias) {
  float dist = length(delta);
  if (dist < 1e-4 || dist > radiusM) {
    return 0.0;
  }
  vec3 dir = delta / dist;
  float cosAngle = dot(viewDir, dir);
  float falloff = ashfoxPostGtaoFalloff(dist, radiusM);
  return saturate((cosAngle - bias) * falloff);
}

float ashfoxPostBilateralWeight(
  float depthCenter,
  float depthTap,
  vec3 normCenter,
  vec3 normTap,
  float depthSigmaM,
  float normPower
) {
  float dz = abs(depthCenter - depthTap);
  float wd = exp(-dz / max(depthSigmaM, 1e-4));
  float nd = saturate(dot(ashfoxPostSafeNormalize(normCenter), ashfoxPostSafeNormalize(normTap)));
  float wn = pow(nd, normPower);
  return wd * wn;
}

float ashfoxPostSsrEdgeFade(vec2 uv, float margin) {
  vec2 lo = smoothstep(vec2(0.0, 0.0), vec2(margin, margin), uv);
  vec2 hi = smoothstep(vec2(0.0, 0.0), vec2(margin, margin), vec2(1.0, 1.0) - uv);
  return lo.x * lo.y * hi.x * hi.y;
}

// Dielectric water Schlick Fresnel for IOR 1.333: F0 = ((1.333 - 1) / (1.333 + 1))^2 ≈ 0.0203732.
float ashfoxPostWaterFresnel(float cosTheta) {
  float f0 = 0.0203732;
  float m = 1.0 - saturate(cosTheta);
  float m2 = m * m;
  return f0 + (1.0 - f0) * m2 * m2 * m;
}

float ashfoxPostSsrWeight(
  float roughness,
  float puddleCoverage,
  float reflectMask,
  float cosTheta
) {
  float r = clamp(roughness, 0.0, 1.0);
  float p = clamp(puddleCoverage, 0.0, 1.0);
  float m = clamp(reflectMask, 0.0, 1.0);
  // Linear roughness attenuation reaching zero at the dry diffuse bound (0.78) without squaring.
  float gloss = 1.0 - saturate(r / 0.78);
  float nfF0 = mix(0.04, 0.0203732, m);
  float nfOneMinus = saturate(1.0 - cosTheta);
  float nfOneMinus2 = nfOneMinus * nfOneMinus;
  float nfF = nfF0 + (1.0 - nfF0) * nfOneMinus2 * nfOneMinus2 * nfOneMinus;
  float nonFilmW = saturate(max(gloss, m) * nfF);
  if (p <= 0.0) {
    return nonFilmW;
  }
  return saturate(mix(nonFilmW, ashfoxPostWaterFresnel(cosTheta), p));
}

float ashfoxPostSsrHitValid(
  float sceneDepthM,
  float rayDepthM,
  float thicknessM,
  float normalDotRay
) {
  if (sceneDepthM <= 0.0 || rayDepthM <= 0.0) {
    return 0.0;
  }
  float diff = rayDepthM - sceneDepthM;
  if (diff < 0.0 || diff > thicknessM) {
    return 0.0;
  }
  return normalDotRay < 0.1 ? 1.0 : 0.0;
}

vec3 ashfoxPostEnvMissRadiance(
  vec3 reflDir,
  vec3 horizonRgb,
  vec3 zenithRgb,
  float roughness
) {
  float up = saturate(reflDir.y * 0.5 + 0.5);
  float blur = mix(1.0, 0.5, saturate(roughness));
  vec3 sky = mix(horizonRgb, zenithRgb, pow(up, 0.85 * blur));
  float groundDim = mix(0.28, 1.0, smoothstep(-0.15, 0.15, reflDir.y));
  return sky * groundDim;
}

// Live world-space sky and storm-deck environment radiance matching worldSky.frag.glsl.
vec3 ashfoxPostStormEnvRadiance(
  vec3 worldReflDir,
  vec3 horizonRgb,
  vec3 zenithRgb,
  float storm,
  float cloudCover,
  float daylight,
  float roughness
) {
  float s = clamp(storm, 0.0, 1.0);
  float cov = clamp(cloudCover, 0.0, 1.0);
  float day = clamp(daylight, 0.0, 1.0);
  float h = clamp(worldReflDir.y, 0.0, 1.0);
  float blur = mix(1.0, 0.5, saturate(roughness));
  vec3 baseSky = mix(horizonRgb, zenithRgb, pow(max(h, 0.0), 0.75 * blur));
  float skyLum = ashfoxPostLuma(baseSky);
  vec3 desat = mix(baseSky, ashfoxVec3(skyLum), s * 0.85);
  vec3 dayOvercast = mix(desat, ashfoxVec3(skyLum * mix(0.88, 0.62, cov)), s * 0.45);
  float nightStorm = s * (1.0 - day);
  vec3 stormGlow = vec3(
    mix(0.0008, 0.0018, smoothstep(0.0, 0.45, h)),
    mix(0.0012, 0.0026, smoothstep(0.0, 0.45, h)),
    mix(0.0024, 0.0048, smoothstep(0.0, 0.45, h))
  );
  vec3 liveSky = mix(dayOvercast, max(dayOvercast, stormGlow), nightStorm * 0.9);
  float groundDim = mix(0.28, 1.0, smoothstep(-0.15, 0.15, worldReflDir.y));
  return max(liveSky, ashfoxVec3(0.0)) * groundDim;
}

vec3 ashfoxPostBloomThreshold(vec3 emissiveLinear, float threshold, float knee) {
  vec3 c = max(emissiveLinear, ashfoxVec3(0.0));
  float br = max(c.r, max(c.g, c.b));
  float k = max(knee, 1e-4);
  float soft = clamp(br - threshold + k, 0.0, 2.0 * k);
  soft = (soft * soft) / (4.0 * k);
  float contrib = max(soft, br - threshold) / max(br, 1e-4);
  return c * max(contrib, 0.0);
}

float ashfoxPostKarisWeight(vec3 colorLinear) {
  return 1.0 / (1.0 + max(ashfoxPostLuma(max(colorLinear, ashfoxVec3(0.0))), 0.0));
}

vec3 ashfoxPostClipAabb(vec3 minC, vec3 maxC, vec3 history) {
  vec3 center = 0.5 * (maxC + minC);
  vec3 extent = 0.5 * (maxC - minC) + ashfoxVec3(1e-4);
  vec3 offset = history - center;
  vec3 unit = abs(offset / extent);
  float maxUnit = max(unit.x, max(unit.y, unit.z));
  return maxUnit > 1.0 ? center + offset / maxUnit : history;
}

float ashfoxPostHistoryWeight(
  float prevDepthM,
  float currDepthM,
  float baseAlpha,
  float historyValid
) {
  if (historyValid < 0.5 || prevDepthM <= 0.0 || currDepthM <= 0.0) {
    return 1.0;
  }
  float rel = abs(prevDepthM - currDepthM) / max(currDepthM, 0.25);
  return rel > 0.12 ? 1.0 : clamp(baseAlpha, 0.0, 1.0);
}

vec3 ashfoxPostAgxInset(vec3 c) {
  return vec3(
    dot(vec3(0.842479062253094, 0.0784335999999992, 0.0792237451477643), c),
    dot(vec3(0.0423282422610123, 0.878468636469772, 0.0791661274605434), c),
    dot(vec3(0.0423756549057051, 0.0784336, 0.879142973793104), c)
  );
}

vec3 ashfoxPostAgxOutset(vec3 c) {
  return vec3(
    dot(vec3(1.19687900512017, -0.0980208811401368, -0.0990297440797205), c),
    dot(vec3(-0.0528968517574562, 1.15190312990417, -0.0989611768448433), c),
    dot(vec3(-0.0529716355144438, -0.0980434501171241, 1.15107367264116), c)
  );
}

vec3 ashfoxPostAgxContrast(vec3 x) {
  vec3 x2 = x * x;
  vec3 x4 = x2 * x2;
  return 15.5 * x4 * x2
    - 40.14 * x4 * x
    + 31.96 * x4
    - 6.868 * x2 * x
    + 0.4298 * x2
    + 0.1191 * x
    - 0.00232;
}

vec3 ashfoxPostAgxLinear(vec3 colorLinear, float exposureMul) {
  vec3 c = max(colorLinear * exposureMul, ashfoxVec3(0.0));
  c = ashfoxPostAgxInset(c);
  c = max(c, ashfoxVec3(1e-10));
  c = log2(c);
  c = (c - ashfoxVec3(-12.47393)) / (4.026069 - (-12.47393));
  c = clamp(c, ashfoxVec3(0.0), ashfoxVec3(1.0));
  c = ashfoxPostAgxContrast(c);
  c = ashfoxPostAgxOutset(c);
  c = max(c, ashfoxVec3(0.0));
  // Filmic AgX Punchy display look: anchored deep blacks, crisp midtones, smooth highlight roll-off.
  vec3 lin = clamp(pow(c, ashfoxVec3(2.2)), ashfoxVec3(0.0), ashfoxVec3(1.0));
  lin = max(lin - ashfoxVec3(0.002), ashfoxVec3(0.0)) * 1.06;
  lin = pow(clamp(lin, ashfoxVec3(0.0), ashfoxVec3(1.0)), ashfoxVec3(1.26));
  float luma = ashfoxPostLuma(lin);
  lin = max(mix(ashfoxVec3(luma), lin, 1.18), ashfoxVec3(0.0));
  return clamp(lin, ashfoxVec3(0.0), ashfoxVec3(1.0));
}

vec3 ashfoxPostLinearToSrgb(vec3 c) {
  vec3 lin = clamp(c, ashfoxVec3(0.0), ashfoxVec3(1.0));
  vec3 lo = lin * 12.92;
  vec3 hi = 1.055 * pow(max(lin, ashfoxVec3(1e-8)), ashfoxVec3(1.0 / 2.4)) - 0.055;
  return vec3(
    lin.r <= 0.0031308 ? lo.r : hi.r,
    lin.g <= 0.0031308 ? lo.g : hi.g,
    lin.b <= 0.0031308 ? lo.b : hi.b
  );
}

vec3 ashfoxPostApplyGtao(vec3 sceneLinear, vec3 emissiveLinear, float ao, float indirectShare) {
  float clampedAo = clamp(ao, 0.0, 1.0);
  vec3 base = max(sceneLinear - max(emissiveLinear, ashfoxVec3(0.0)), ashfoxVec3(0.0));
  float factor = mix(1.0, clampedAo, clamp(indirectShare, 0.0, 1.0));
  return base * factor + max(emissiveLinear, ashfoxVec3(0.0));
}

vec3 ashfoxPostComposite(
  vec3 sceneLinear,
  vec3 emissiveLinear,
  float ao,
  vec3 ssrLinear,
  float ssrWeight,
  vec3 bloomLinear,
  float exposureMul,
  float bloomIntensity,
  float indirectShare,
  int applyAgx
) {
  vec3 lit = ashfoxPostApplyGtao(sceneLinear, emissiveLinear, ao, indirectShare);
  lit = mix(lit, max(ssrLinear, ashfoxVec3(0.0)), clamp(ssrWeight, 0.0, 1.0));
  lit += max(bloomLinear, ashfoxVec3(0.0)) * max(bloomIntensity, 0.0);
  if (applyAgx != 0) {
    return ashfoxPostAgxLinear(lit, exposureMul);
  }
  return clamp(lit * exposureMul, ashfoxVec3(0.0), ashfoxVec3(1.0));
}

// Phase 2 camera optics: auto-exposure metering, asymmetric adaptation, and TAA resolve.

float ashfoxPostLogLum(vec3 colorLinear, float minLum, float maxLum) {
  float luma = clamp(ashfoxPostLuma(max(colorLinear, ashfoxVec3(0.0))), max(minLum, 1e-6), max(maxLum, 1e-5));
  return log(luma);
}

float ashfoxPostLuminanceWeight(vec2 uv, float sceneAlpha, float vignetteWeight) {
  if (sceneAlpha <= 0.01) {
    return 0.0;
  }
  vec2 centered = uv * 2.0 - 1.0;
  float r2 = dot(centered, centered);
  float center = exp(-r2 * 0.85);
  return mix(1.0, center, saturate(vignetteWeight));
}

float ashfoxPostTargetEv(
  float avgLogLum,
  float keyValue,
  float compEv,
  float minEv,
  float maxEv
) {
  float lum = max(exp(clamp(avgLogLum, -16.0, 16.0)), 1e-6);
  float rawEv = log2(max(keyValue, 1e-6) / lum) + compEv;
  return clamp(rawEv, minEv, maxEv);
}

float ashfoxPostAdaptEv(
  float currentEv,
  float targetEv,
  float dtSeconds,
  float brightSpeed,
  float darkSpeed,
  float minEv,
  float maxEv
) {
  float dt = max(dtSeconds, 0.0);
  float cur = clamp(currentEv, minEv, maxEv);
  float tgt = clamp(targetEv, minEv, maxEv);
  float speed = tgt < cur ? max(brightSpeed, 0.0) : max(darkSpeed, 0.0);
  float alpha = 1.0 - exp(-speed * dt);
  return clamp(cur + (tgt - cur) * alpha, minEv, maxEv);
}

vec2 ashfoxPostMotionUv(vec4 currClip, vec4 prevClip) {
  float cw = abs(currClip.w) > 1e-6 ? currClip.w : 1.0;
  float pw = abs(prevClip.w) > 1e-6 ? prevClip.w : 1.0;
  vec2 currNdc = currClip.xy / cw;
  vec2 prevNdc = prevClip.xy / pw;
  return (prevNdc - currNdc) * 0.5;
}

vec2 ashfoxPostReliefMotionUv(
  vec2 currViewDirXy,
  vec2 prevViewDirXy,
  float pomDepthM,
  float viewDirZ
) {
  float denom = max(abs(viewDirZ), 0.25);
  return (currViewDirXy - prevViewDirXy) * (pomDepthM / denom);
}

vec3 ashfoxPostRgbToYCoCg(vec3 c) {
  float y = dot(c, vec3(0.25, 0.5, 0.25));
  float co = dot(c, vec3(0.5, 0.0, -0.5));
  float cg = dot(c, vec3(-0.25, 0.5, -0.25));
  return vec3(y, co, cg);
}

vec3 ashfoxPostYCoCgToRgb(vec3 ycocg) {
  float y = ycocg.x;
  float co = ycocg.y;
  float cg = ycocg.z;
  return max(vec3(y + co - cg, y + cg, y - co - cg), ashfoxVec3(0.0));
}

float ashfoxPostTaaExposureWeight(float prevExpMul, float currExpMul, float baseAlpha) {
  float p = max(prevExpMul, 1e-6);
  float c = max(currExpMul, 1e-6);
  float jump = abs(log2(c / p));
  float relax = saturate(jump * 0.5);
  return clamp(mix(baseAlpha, 1.0, relax), 0.0, 1.0);
}

vec3 ashfoxPostCompensateExposure(vec3 colorLinear, float prevExpMul, float currExpMul) {
  float ratio = clamp(max(currExpMul, 1e-6) / max(prevExpMul, 1e-6), 0.25, 4.0);
  return max(colorLinear * ratio, ashfoxVec3(0.0));
}

float ashfoxPostTaaAlpha(
  float baseAlpha,
  float reactiveWeight,
  float reliefWeight,
  float prevDepthM,
  float currDepthM,
  float prevExpMul,
  float currExpMul,
  float historyValid,
  int outOfBounds
) {
  if (historyValid < 0.5 || outOfBounds != 0) {
    return 1.0;
  }
  if ((prevDepthM <= 0.0) != (currDepthM <= 0.0)) {
    return 1.0;
  }
  if (currDepthM > 0.0 && prevDepthM > 0.0) {
    float relDepth = abs(prevDepthM - currDepthM) / max(currDepthM, 0.25);
    if (relDepth > 0.1) {
      return 1.0;
    }
  }
  float expAlpha = ashfoxPostTaaExposureWeight(prevExpMul, currExpMul, baseAlpha);
  float reactive = saturate(reactiveWeight);
  float relief = saturate(reliefWeight) * 0.45;
  return clamp(max(expAlpha, max(reactive, relief)), 0.03, 1.0);
}

vec3 ashfoxPostTaaResolve(
  vec3 currLinear,
  vec3 prevLinear,
  vec3 minYCoCg,
  vec3 maxYCoCg,
  float alpha
) {
  vec3 prevY = ashfoxPostRgbToYCoCg(max(prevLinear, ashfoxVec3(0.0)));
  vec3 clampedY = ashfoxPostClipAabb(minYCoCg, maxYCoCg, prevY);
  vec3 clampedRgb = ashfoxPostYCoCgToRgb(clampedY);
  return max(mix(clampedRgb, max(currLinear, ashfoxVec3(0.0)), clamp(alpha, 0.0, 1.0)), ashfoxVec3(0.0));
}
