// @section postCore
// @ashfox:generated-start post
// Generated from packages/library/sdk/shader-core/post.core.glsl (glsl); do not edit.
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
  vec4 view = ((invProj) * (clip));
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
  return clamp((radiusM - distM) / max(radiusM - start, 1e-4), 0.0, 1.0);
}

float ashfoxPostGtaoSliceOccl(vec3 viewDir, vec3 delta, float radiusM, float bias) {
  float dist = length(delta);
  if (dist < 1e-4 || dist > radiusM) {
    return 0.0;
  }
  vec3 dir = delta / dist;
  float cosAngle = dot(viewDir, dir);
  float falloff = ashfoxPostGtaoFalloff(dist, radiusM);
  return clamp((cosAngle - bias) * falloff, 0.0, 1.0);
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
  float nd = clamp(dot(ashfoxPostSafeNormalize(normCenter), ashfoxPostSafeNormalize(normTap)), 0.0, 1.0);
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
  float m = 1.0 - clamp(cosTheta, 0.0, 1.0);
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
  float gloss = 1.0 - clamp(r / 0.78, 0.0, 1.0);
  float nfF0 = mix(0.04, 0.0203732, m);
  float nfOneMinus = clamp(1.0 - cosTheta, 0.0, 1.0);
  float nfOneMinus2 = nfOneMinus * nfOneMinus;
  float nfF = nfF0 + (1.0 - nfF0) * nfOneMinus2 * nfOneMinus2 * nfOneMinus;
  float nonFilmW = clamp(max(gloss, m) * nfF, 0.0, 1.0);
  if (p <= 0.0) {
    return nonFilmW;
  }
  return clamp(mix(nonFilmW, ashfoxPostWaterFresnel(cosTheta), p), 0.0, 1.0);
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
  float up = clamp(reflDir.y * 0.5 + 0.5, 0.0, 1.0);
  float blur = mix(1.0, 0.5, clamp(roughness, 0.0, 1.0));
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
  float blur = mix(1.0, 0.5, clamp(roughness, 0.0, 1.0));
  vec3 baseSky = mix(horizonRgb, zenithRgb, pow(max(h, 0.0), 0.75 * blur));
  float skyLum = ashfoxPostLuma(baseSky);
  vec3 desat = mix(baseSky, vec3(skyLum), s * 0.85);
  vec3 dayOvercast = mix(desat, vec3(skyLum * mix(0.88, 0.62, cov)), s * 0.45);
  float nightStorm = s * (1.0 - day);
  vec3 stormGlow = vec3(
    mix(0.0008, 0.0018, smoothstep(0.0, 0.45, h)),
    mix(0.0012, 0.0026, smoothstep(0.0, 0.45, h)),
    mix(0.0024, 0.0048, smoothstep(0.0, 0.45, h))
  );
  vec3 liveSky = mix(dayOvercast, max(dayOvercast, stormGlow), nightStorm * 0.9);
  float groundDim = mix(0.28, 1.0, smoothstep(-0.15, 0.15, worldReflDir.y));
  return max(liveSky, vec3(0.0)) * groundDim;
}

vec3 ashfoxPostBloomThreshold(vec3 emissiveLinear, float threshold, float knee) {
  vec3 c = max(emissiveLinear, vec3(0.0));
  float br = max(c.r, max(c.g, c.b));
  float k = max(knee, 1e-4);
  float soft = clamp(br - threshold + k, 0.0, 2.0 * k);
  soft = (soft * soft) / (4.0 * k);
  float contrib = max(soft, br - threshold) / max(br, 1e-4);
  return c * max(contrib, 0.0);
}

float ashfoxPostKarisWeight(vec3 colorLinear) {
  return 1.0 / (1.0 + max(ashfoxPostLuma(max(colorLinear, vec3(0.0))), 0.0));
}

vec3 ashfoxPostClipAabb(vec3 minC, vec3 maxC, vec3 history) {
  vec3 center = 0.5 * (maxC + minC);
  vec3 extent = 0.5 * (maxC - minC) + vec3(1e-4);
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
  vec3 c = max(colorLinear * exposureMul, vec3(0.0));
  c = ashfoxPostAgxInset(c);
  c = max(c, vec3(1e-10));
  c = log2(c);
  c = (c - vec3(-12.47393)) / (4.026069 - (-12.47393));
  c = clamp(c, vec3(0.0), vec3(1.0));
  c = ashfoxPostAgxContrast(c);
  c = ashfoxPostAgxOutset(c);
  c = max(c, vec3(0.0));
  return clamp(pow(c, vec3(2.2)), vec3(0.0), vec3(1.0));
}

vec3 ashfoxPostLinearToSrgb(vec3 c) {
  vec3 lin = clamp(c, vec3(0.0), vec3(1.0));
  vec3 lo = lin * 12.92;
  vec3 hi = 1.055 * pow(max(lin, vec3(1e-8)), vec3(1.0 / 2.4)) - 0.055;
  return vec3(
    lin.r <= 0.0031308 ? lo.r : hi.r,
    lin.g <= 0.0031308 ? lo.g : hi.g,
    lin.b <= 0.0031308 ? lo.b : hi.b
  );
}

vec3 ashfoxPostApplyGtao(vec3 sceneLinear, vec3 emissiveLinear, float ao, float indirectShare) {
  float clampedAo = clamp(ao, 0.0, 1.0);
  vec3 base = max(sceneLinear - max(emissiveLinear, vec3(0.0)), vec3(0.0));
  float factor = mix(1.0, clampedAo, clamp(indirectShare, 0.0, 1.0));
  return base * factor + max(emissiveLinear, vec3(0.0));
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
  lit = mix(lit, max(ssrLinear, vec3(0.0)), clamp(ssrWeight, 0.0, 1.0));
  lit += max(bloomLinear, vec3(0.0)) * max(bloomIntensity, 0.0);
  if (applyAgx != 0) {
    return ashfoxPostAgxLinear(lit, exposureMul);
  }
  return clamp(lit * exposureMul, vec3(0.0), vec3(1.0));
}

// Phase 2 camera optics: auto-exposure metering, asymmetric adaptation, and TAA resolve.

float ashfoxPostLogLum(vec3 colorLinear, float minLum, float maxLum) {
  float luma = clamp(ashfoxPostLuma(max(colorLinear, vec3(0.0))), max(minLum, 1e-6), max(maxLum, 1e-5));
  return log(luma);
}

float ashfoxPostLuminanceWeight(vec2 uv, float sceneAlpha, float vignetteWeight) {
  if (sceneAlpha <= 0.01) {
    return 0.0;
  }
  vec2 centered = uv * 2.0 - 1.0;
  float r2 = dot(centered, centered);
  float center = exp(-r2 * 0.85);
  return mix(1.0, center, clamp(vignetteWeight, 0.0, 1.0));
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
  return max(vec3(y + co - cg, y + cg, y - co - cg), vec3(0.0));
}

float ashfoxPostTaaExposureWeight(float prevExpMul, float currExpMul, float baseAlpha) {
  float p = max(prevExpMul, 1e-6);
  float c = max(currExpMul, 1e-6);
  float jump = abs(log2(c / p));
  float relax = clamp(jump * 0.5, 0.0, 1.0);
  return clamp(mix(baseAlpha, 1.0, relax), 0.0, 1.0);
}

vec3 ashfoxPostCompensateExposure(vec3 colorLinear, float prevExpMul, float currExpMul) {
  float ratio = clamp(max(currExpMul, 1e-6) / max(prevExpMul, 1e-6), 0.25, 4.0);
  return max(colorLinear * ratio, vec3(0.0));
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
  float reactive = clamp(reactiveWeight, 0.0, 1.0);
  float relief = clamp(reliefWeight, 0.0, 1.0) * 0.45;
  return clamp(max(expAlpha, max(reactive, relief)), 0.03, 1.0);
}

vec3 ashfoxPostTaaResolve(
  vec3 currLinear,
  vec3 prevLinear,
  vec3 minYCoCg,
  vec3 maxYCoCg,
  float alpha
) {
  vec3 prevY = ashfoxPostRgbToYCoCg(max(prevLinear, vec3(0.0)));
  vec3 clampedY = ashfoxPostClipAabb(minYCoCg, maxYCoCg, prevY);
  vec3 clampedRgb = ashfoxPostYCoCgToRgb(clampedY);
  return max(mix(clampedRgb, max(currLinear, vec3(0.0)), clamp(alpha, 0.0, 1.0)), vec3(0.0));
}
// @ashfox:generated-end post

// @ashfox:generated-start filmGrade
// Generated from packages/library/sdk/shader-core/filmGrade.core.glsl (glsl); do not edit.
// Luminance-dependent display-linear film grade (contrast, saturation, shadow and highlight fade).
// Contrast is a quartic toe on the square-root encoding, mirrored about linear 0.25: its slope is
// the contrast value at the pivot and 1 at black and white, so both ends and dim night light keep
// detail. A color that would leave the gamut moves toward the neutral of its new luminance.
vec3 ashfoxFilmGrade(vec3 colorLinear, float saturation, float shadowFade, float highlightFade, float contrast) {
  vec3 c = max(colorLinear, vec3(0.0));
  float sat = clamp(saturation, 0.0, 2.0);
  float shFade = clamp(shadowFade, 0.0, 1.0);
  float hiFade = clamp(highlightFade, 0.0, 1.0);
  float k = clamp(contrast, 0.5, 2.0);
  if (sat == 1.0 && shFade == 0.0 && hiFade == 0.0 && k == 1.0) {
    return c;
  }
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  if (k != 1.0) {
    float encoded = sqrt(min(lum, 1.0));
    float t = 2.0 * min(encoded, 1.0 - encoded);
    t = 0.5 * (t + (k - 1.0) * t * t * t * (t - 1.0));
    if (encoded > 0.5) {
      t = 1.0 - t;
    }
    float toned = t * t;
    c = c * (toned / max(lum, 0.000001));
    float peak = max(c.r, max(c.g, c.b));
    if (peak > 1.0) {
      c = mix(vec3(toned), c, (1.0 - toned) / (peak - toned));
    }
    lum = toned;
  }
  float shadowMask = 1.0 - smoothstep(0.015, 0.20, lum);
  float hiMask = smoothstep(0.50, 0.94, lum);
  sat *= mix(1.0, 1.0 - shFade * 0.85, shadowMask);
  sat *= mix(1.0, 1.0 - hiFade * 0.78, hiMask);
  return max(mix(vec3(lum), c, sat), vec3(0.0));
}
// @ashfox:generated-end filmGrade

vec3 ashfoxSampleHalfResShafts(
  sampler2D shaftTex,
  vec2 uv,
  float centerDepthM,
  vec2 halfTexel,
  float sigmaM,
  float intensity
) {
  vec2 baseUv = floor(uv / halfTexel) * halfTexel + halfTexel * 0.5;
  vec3 acc = vec3(0.0);
  float wSum = 0.0;
  float inv2Sigma2 = 0.5 / max(sigmaM * sigmaM, 1e-8);
  for (int y = 0; y <= 1; y++) {
    for (int x = 0; x <= 1; x++) {
      vec2 sUv = clamp(baseUv + (vec2(float(x), float(y)) - 0.5) * halfTexel, vec2(0.0), vec2(1.0));
      vec4 s = texture(shaftTex, sUv);
      float d = s.a - centerDepthM;
      float w = exp(-(d * d) * inv2Sigma2);
      acc += s.rgb * w;
      wSum += w;
    }
  }
  vec3 shaft = wSum > 0.0001 ? acc / wSum : texture(shaftTex, uv).rgb;
  return max(shaft, vec3(0.0)) * intensity;
}

// @section quadVert
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}

// @section gbufferVert
uniform mat4 uPrevModelMatrix;
#ifdef ASHFOX_JOINTS
uniform highp sampler2D uPrevJoints;
uniform bool uUsePrevJoints;
mat4 previousJoint(int slot, mat4 current) {
  if (!uUsePrevJoints || slot < 0) return current;
  int columns = textureSize(uPrevJoints, 0).x / 4;
  ivec2 start = ivec2(4 * (slot % columns), slot / columns);
  vec4 origin = texelFetch(uPrevJoints, start + ivec2(3, 0), 0);
  if (origin.w == 0.0) return current;
  return mat4(texelFetch(uPrevJoints, start, 0),
              texelFetch(uPrevJoints, start + ivec2(1, 0), 0),
              texelFetch(uPrevJoints, start + ivec2(2, 0), 0), origin);
}
#endif
uniform mat4 uCurrUnjitteredViewProj;
uniform mat4 uPrevViewProj;
uniform float uWindTime;
uniform float uWindPrevTime;
uniform float uWindAmp;
uniform float uWaveAmplitude;
uniform float uWaveTime;
uniform float uWavePrevTime;
uniform float uIsWater;
uniform float uEntityWetExposure;
uniform float uAtlasUvScale;
uniform vec4 uTerrainAtlas;

#ifdef ASHFOX_GBUF_SKY_EDGE
attribute vec4 _sky_edge;
#endif
#ifdef ASHFOX_GBUF_WET_EXP
attribute float aAshfoxWetExposure;
#endif
#ifdef ASHFOX_GBUF_ATLAS_LAYER
attribute float ashfoxAtlasLayer;
#endif
#ifdef ASHFOX_GBUF_UV1_LAYER
attribute vec2 uv1;
#endif
#ifdef ASHFOX_GBUF_ARRAY_LAYER
attribute uint ashfoxLayer;
#endif

out vec3 vViewPos;
out vec3 vViewNormal;
out vec3 vWorldPos;
out vec3 vWorldNormal;
out vec2 vUv;
out vec2 vTileUv;
out vec3 vLampColor;
out float vWorldUp;
out float vSkyExposure;
flat out float vAtlasLayer;
out vec4 vCurrClip;
out vec4 vPrevClip;
out vec3 vCurrViewDir;
out vec3 vPrevViewDir;

vec3 ashfoxDeformOffset(vec3 localPos, vec2 uvCoord, float windTime, float waveTime) {
  vec3 d = vec3(0.0);
  if (uWindAmp > 0.0001) {
    float phase = localPos.x * 0.73 + localPos.z * 0.59 + localPos.y * 0.31;
    float sway = sin(windTime * 1.9 + phase) * 0.65 + sin(windTime * 3.1 + phase * 1.7) * 0.35;
    float weight = clamp(uvCoord.y, 0.0, 1.0);
    d.x += sway * uWindAmp * weight;
    d.z += cos(windTime * 1.5 + phase * 0.9) * uWindAmp * 0.55 * weight;
  }
  if (uIsWater > 0.5 && uWaveAmplitude > 0.0001) {
    float wp = localPos.x * 0.45 + localPos.z * 0.37;
    d.y += sin(waveTime * 1.6 + wp) * uWaveAmplitude;
  }
  return d;
}

void main() {
  vUv = uv;
  #if defined( USE_COLOR_ALPHA )
    vLampColor = max(color.rgb, vec3(0.0));
  #elif defined( USE_COLOR )
    vLampColor = max(color, vec3(0.0));
  #else
    vLampColor = vec3(1.0);
  #endif
  vec4 baseLocalPos = vec4(position, 1.0);
  vec4 localPos = vec4(position + ashfoxDeformOffset(position, uv, uWindTime, uWaveTime), 1.0);
  vec4 prevLocalPos = vec4(
    position + ashfoxDeformOffset(position, uv, uWindPrevTime, uWavePrevTime),
    1.0
  );
  vec3 localNorm = ashfoxNormal(normal);
  #ifdef USE_INSTANCING
    baseLocalPos = instanceMatrix * baseLocalPos;
    localPos = instanceMatrix * localPos;
    #ifdef ASHFOX_JOINTS
      #ifdef ASHFOX_CLUSTER
        int jointSlot = propRow.w;
      #else
        int jointSlot = gl_InstanceID;
      #endif
      prevLocalPos = previousJoint(jointSlot, instanceMatrix) * prevLocalPos;
    #else
      prevLocalPos = instanceMatrix * prevLocalPos;
    #endif
    localNorm = mat3(instanceMatrix) * localNorm;
  #endif
  vec4 worldPos = modelMatrix * baseLocalPos;
  vec4 motionWorldPos = modelMatrix * localPos;
  vec4 prevWorldPos = uPrevModelMatrix * prevLocalPos;
  vec4 viewPos = viewMatrix * worldPos;
  vec3 worldNorm = normalize(mat3(modelMatrix) * localNorm);
  vWorldPos = worldPos.xyz;
  vWorldNormal = worldNorm;
  vViewPos = viewPos.xyz;
  vViewNormal = normalize(mat3(viewMatrix) * worldNorm);
  vWorldUp = worldNorm.y;
  #ifdef ASHFOX_GBUF_SKY_EDGE
    vSkyExposure = clamp(_sky_edge.y, 0.0, 1.0);
  #elif defined(ASHFOX_GBUF_WET_EXP)
    vSkyExposure = clamp(aAshfoxWetExposure, 0.0, 1.0);
  #else
    vSkyExposure = clamp(uEntityWetExposure, 0.0, 1.0);
  #endif
  #ifdef ASHFOX_GBUF_ATLAS_LAYER
    vAtlasLayer = ashfoxAtlasLayer;
    vTileUv = uv;
  #elif defined(ASHFOX_GBUF_SCATTER)
    vec2 gbufGrid = max(uTerrainAtlas.xy, vec2(1.0));
    vec2 gbufCell = floor(uv * gbufGrid);
    vAtlasLayer = dot(gbufCell, vec2(1.0, gbufGrid.x));
    vTileUv = uv * gbufGrid - gbufCell;
  #elif defined(ASHFOX_GBUF_UV1_LAYER)
    vAtlasLayer = floor(uv1.y * 255.0 + 0.5);
    vTileUv = uv * uAtlasUvScale;
  #elif defined(ASHFOX_GBUF_ARRAY_LAYER)
    vAtlasLayer = float(ashfoxLayer);
    vTileUv = uv * uAtlasUvScale;
  #else
    vAtlasLayer = uTerrainAtlas.x > 0.5 ? 0.0 : -1.0;
    vTileUv = uv * uAtlasUvScale;
  #endif
  vCurrClip = uCurrUnjitteredViewProj * motionWorldPos;
  vPrevClip = uPrevViewProj * prevWorldPos;
  vCurrViewDir = normalize(vCurrClip.xyz / max(abs(vCurrClip.w), 1e-5));
  vPrevViewDir = normalize(vPrevClip.xyz / max(abs(vPrevClip.w), 1e-5));
  gl_Position = projectionMatrix * viewPos;
}

// @section gbufferFrag
uniform float uRoughness;
uniform float uMetalness;
uniform float uPuddleCoverage;
uniform float uHasMaterialPuddle;
uniform float uReflectMask;
uniform float uSurfaceWetness;
uniform float uRainIntensity;
uniform vec2 uWetRippleParams;
uniform vec4 uWetTuning;
uniform float uWetDryCutoff;
uniform float uWetExposureMode;
uniform float uHasPackedOrmh;
uniform float uHasBasinNormal;
uniform float uHasLayerWetTex;
uniform sampler2D uLayerWetTex;
uniform vec4 uTerrainAtlas;
uniform vec2 uAtlasFlipY;
uniform float uAlphaTest;
uniform float uFoliage;
uniform float uHasMap;
uniform sampler2D uMap;
uniform float uHasRoughnessMap;
#ifdef ASHFOX_GBUF_ARR_ORMH
uniform highp sampler2DArray uRoughnessMap;
#else
uniform sampler2D uRoughnessMap;
#endif
uniform float uHasNormalMap;
#ifdef ASHFOX_GBUF_ARR_NORM
uniform highp sampler2DArray uNormalMap;
#else
uniform sampler2D uNormalMap;
#endif
uniform vec3 uRippleParams;
uniform float uRippleTime;
uniform float uHasEmissiveMap;
uniform vec2 uEmissiveArrGrid;
#ifdef ASHFOX_GBUF_ARR_EMISSIVE
uniform highp sampler2DArray uEmissiveMap;
#else
uniform sampler2D uEmissiveMap;
#endif
uniform vec3 uEmissiveColor;
uniform float uEmissiveIntensity;
uniform float uEmissiveVertexColor;
uniform float uIsTransparent;
uniform float uStaticAo;
uniform float uPomDepthM;
uniform float uIsWater;
#ifdef ASHFOX_GBUF_SURFACE
uniform highp sampler2DArray uSurfaceBase;
uniform vec3 uSurfaceEmission[ASHFOX_GBUF_SURFACE];
uniform float uSurfaceGlowFrom;
#endif

in vec3 vViewPos;
in vec3 vViewNormal;
in vec3 vWorldPos;
in vec3 vWorldNormal;
in vec2 vUv;
in vec2 vTileUv;
in vec3 vLampColor;
in float vWorldUp;
in float vSkyExposure;
flat in float vAtlasLayer;
in vec4 vCurrClip;
in vec4 vPrevClip;
in vec3 vCurrViewDir;
in vec3 vPrevViewDir;

layout(location = 0) out vec4 outDepthNormal;
layout(location = 1) out vec4 outMaterial;
layout(location = 2) out vec4 outEmissive;
layout(location = 3) out vec4 outVelocity;

#if !defined(ASHFOX_GBUF_ARR_NORM) || !defined(ASHFOX_GBUF_ARR_ORMH)
vec4 gbufSampleAtlas2d(vec2 localUv, vec2 dx, vec2 dy, float layerIdx, sampler2D tex, vec4 atlasMeta, float flipY) {
  float cols = max(atlasMeta.x, 1.0);
  float layer = clamp(floor(layerIdx + 0.5), 0.0, max(atlasMeta.w - 1.0, 0.0));
  float col = mod(layer, cols);
  float row = floor(layer / cols);
  vec2 texSize = max(vec2(textureSize(tex, 0)), vec2(1.0));
  float tilePx = max(atlasMeta.z, 1.0);
  vec2 scale = vec2(tilePx) / texSize;
  float mipFoot = max(1.0, max(length(dx), length(dy)) * tilePx);
  vec2 inset = clamp(vec2(0.5 * mipFoot) / tilePx, vec2(0.0), vec2(0.45));
  if (tilePx <= 1.0) inset = vec2(0.5);
  vec2 safeLocal = clamp(fract(localUv), inset, vec2(1.0) - inset);
  vec2 uv = (vec2(col, row) * tilePx + safeLocal * tilePx) / texSize;
  vec2 gdx = dx * scale;
  vec2 gdy = dy * scale;
  if (flipY > 0.5) {
    uv.y = 1.0 - uv.y;
    gdx.y = -gdx.y;
    gdy.y = -gdy.y;
  }
  return textureGrad(tex, uv, gdx, gdy);
}
#endif

vec3 gbufSampleRipple(vec2 uv, float gain) {
  #ifndef ASHFOX_GBUF_ARR_NORM
  if (uHasNormalMap > 0.5) {
    vec3 m = texture(uNormalMap, uv).xyz * 2.0 - 1.0;
    return normalize(vec3(m.x * gain, 1.0, m.y * gain));
  }
  #endif
  float hL = ashfoxValueNoise(uv * 8.0 + vec2(-0.08, 0.0));
  float hR = ashfoxValueNoise(uv * 8.0 + vec2(0.08, 0.0));
  float hD = ashfoxValueNoise(uv * 8.0 + vec2(0.0, -0.08));
  float hU = ashfoxValueNoise(uv * 8.0 + vec2(0.0, 0.08));
  return normalize(vec3((hL - hR) * gain * 0.55, 1.0, (hD - hU) * gain * 0.55));
}

void main() {
  if (uAlphaTest > 0.0 && uHasMap > 0.5) {
    float a = texture(uMap, vUv).a;
    if (a < uAlphaTest) discard;
  }
  #ifdef ASHFOX_GBUF_SURFACE
  vec4 surfaceBase = texture(uSurfaceBase, vec3(vTileUv, vAtlasLayer));
  if (uAlphaTest > 0.0 && surfaceBase.a < uAlphaTest) discard;
  #endif
  vec3 n = normalize(vViewNormal);
  if (uRippleParams.x > 0.002 && uFoliage < 0.5) {
    vec3 surfN = normalize(vWorldNormal);
    float distM = max(-vViewPos.z, 0.001);
    float fade = 1.0 - smoothstep(45.0, 160.0, distM);
    float gain = clamp(uRippleParams.x * 0.14, 0.0, 0.18) * fade;
    if (gain > 0.002) {
      float t = uRippleTime;
      vec2 baseUv = vWorldPos.xz / 4.5;
      mat2 turn = mat2(0.8, 0.6, -0.6, 0.8);
      vec3 nA = gbufSampleRipple(baseUv * turn * 1.45 + vec2(t * 0.015, -t * 0.011), gain);
      vec3 nB = gbufSampleRipple(turn * baseUv * 2.37 + vec2(-t * 0.013, t * 0.018) + vec2(0.37, 0.61), gain);
      nA.xz = turn * nA.xz;
      nB.xz = nB.xz * turn;
      vec3 tangN = normalize(mix(nA, nB, 0.38));
      vec3 upRef = abs(surfN.z) < 0.95 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
      vec3 Tvec = normalize(cross(upRef, surfN));
      vec3 Bvec = cross(surfN, Tvec);
      vec3 worldN = normalize(Tvec * tangN.x + surfN * tangN.y + Bvec * tangN.z);
      n = normalize(mat3(viewMatrix) * worldN);
    }
  }
  if (!gl_FrontFacing) n = -n;
  float depthM = max(-vViewPos.z, 0.001);

  bool layerWet = true;
  float hasBasin = 0.0;
  float basinPot = 0.0;
  float lpPorosity = 0.0;
  float surfAffinity = 0.0;
  vec2 tileUv = vTileUv;
  vec2 rawTileDx = dFdx(vTileUv);
  vec2 rawTileDy = dFdy(vTileUv);
  vec3 wpDx = dFdx(vWorldPos);
  vec3 wpDy = dFdy(vWorldPos);
  vec2 tileDx = rawTileDx;
  vec2 tileDy = rawTileDy;
  if (uHasLayerWetTex > 0.5 && vAtlasLayer >= -0.25) {
    int lIdx = clamp(int(floor(vAtlasLayer + 0.5)), 0, 255);
    vec4 lp = texelFetch(uLayerWetTex, ivec2(lIdx, 0), 0);
    int lFlags = int(floor(lp.r * 255.0 + 0.5));
    layerWet = (lFlags & 1) != 0;
    #ifdef ASHFOX_GBUF_SURFACE
    bool gridded = true;
    #else
    bool gridded = uTerrainAtlas.x > 0.5;
    #endif
    if ((lFlags & 4) != 0 && gridded) {
      vec3 surfN = normalize(vWorldNormal);
      vec3 absN = abs(surfN);
      vec3 vT;
      vec3 vB;
      if (absN.y >= absN.x && absN.y >= absN.z) {
        vT = vec3(1.0, 0.0, 0.0);
        vB = vec3(0.0, 0.0, 1.0);
      } else if (absN.x >= absN.z) {
        vT = vec3(0.0, 0.0, surfN.x >= 0.0 ? -1.0 : 1.0);
        vB = vec3(0.0, -1.0, 0.0);
      } else {
        vT = vec3(surfN.z >= 0.0 ? 1.0 : -1.0, 0.0, 0.0);
        vB = vec3(0.0, -1.0, 0.0);
      }
      tileUv = vec2(dot(vWorldPos, vT), dot(vWorldPos, vB));
      tileDx = vec2(dot(wpDx, vT), dot(wpDx, vB));
      tileDy = vec2(dot(wpDy, vT), dot(wpDy, vB));
    }
    if ((lFlags & 2) != 0) {
      hasBasin = 1.0;
      lpPorosity = lp.g;
      surfAffinity = lp.b;
      if (uHasBasinNormal > 0.5) {
        #ifdef ASHFOX_GBUF_ARR_NORM
            float arrLayer = clamp(floor(vAtlasLayer + 0.5), 0.0, float(textureSize(uNormalMap, 0).z - 1));
          float rawBasin = textureGrad(uNormalMap, vec3(tileUv, arrLayer), tileDx, tileDy).a;
        #else
          float rawBasin = uTerrainAtlas.x > 0.5
            ? gbufSampleAtlas2d(tileUv, tileDx, tileDy, vAtlasLayer, uNormalMap, uTerrainAtlas, uAtlasFlipY.x).a
            : texture(uNormalMap, vUv).a;
        #endif
        basinPot = clamp(rawBasin, 0.0, 1.0);
      }
    }
  }

  float rough = uRoughness;
  float ao = uStaticAo;
  float surfHeight = 0.5;
  if (uHasRoughnessMap > 0.5) {
    #ifdef ASHFOX_GBUF_ARR_ORMH
        float arrOrmhLayer = clamp(floor(vAtlasLayer + 0.5), 0.0, float(textureSize(uRoughnessMap, 0).z - 1));
      vec4 orm = textureGrad(uRoughnessMap, vec3(tileUv, arrOrmhLayer), tileDx, tileDy);
    #else
      vec4 orm = uTerrainAtlas.x > 0.5
        ? gbufSampleAtlas2d(tileUv, tileDx, tileDy, vAtlasLayer, uRoughnessMap, uTerrainAtlas, uAtlasFlipY.y)
        : texture(uRoughnessMap, vUv);
    #endif
    rough *= orm.g;
    if (uHasPackedOrmh > 0.5) {
      surfHeight = orm.a;
    }
  }
  // Match forward PBR wet response (surfaceFilm.glsl): separate alpha-tested foliage and water,
  // respect sky exposure shelter, per-layer wet/basin flags, porosity, mortar-first pooling, slope.
  float puddle = 0.0;
  float reflectMask = 0.0;
  if (uFoliage > 0.5) {
    rough = max(rough, 0.78);
    puddle = 0.0;
    reflectMask = 0.0;
  } else if (uIsWater > 0.5) {
    rough = min(rough, 0.06);
    puddle = 0.0;
    reflectMask = 1.0;
  } else {
    float upFacing = clamp(normalize(vWorldNormal).y, -1.0, 1.0);
    float skyExp = uWetExposureMode > 0.5 ? clamp(vSkyExposure, 0.0, 1.0) : 1.0;
    float rainWet = ashfoxWetSkyMask(skyExp, uSurfaceWetness, uWetDryCutoff);
    float porosity = hasBasin > 0.5
      ? lpPorosity
      : (1.0 - clamp(uMetalness, 0.0, 1.0)) * clamp(rough, 0.15, 1.0);
    if (layerWet && (rainWet > 0.001 || uHasMaterialPuddle > 0.5)) {
      float rainAbsorb = ashfoxRainAbsorption(rainWet, upFacing);
      float poolMask = 0.0;
      if (uHasMaterialPuddle > 0.5) {
        poolMask = clamp(uPuddleCoverage * smoothstep(0.85, 0.97, upFacing), 0.0, 1.0);
      } else if (rainWet > 0.0 && uPuddleCoverage > 0.0 && hasBasin > 0.5) {
        AshfoxWeatherField wf = ashfoxEvalWeatherField(
          vWorldPos,
          vWorldNormal,
          ao,
          surfHeight,
          uHasPackedOrmh > 0.5,
          vec2(24.0, 96.0)
        );
        float jointPool = ashfoxSurfacePoolFilm(
          hasBasin,
          basinPot,
          surfAffinity,
          porosity,
          rainWet,
          uPuddleCoverage,
          upFacing,
          surfHeight,
          wf.poolWeight
        );
        float macroPool = ashfoxMacroPoolMask(
          vWorldPos.xz,
          hasBasin,
          surfAffinity,
          porosity,
          rainWet,
          uPuddleCoverage,
          upFacing,
          surfHeight
        );
        poolMask = max(jointPool, macroPool);
      }
      if (rainAbsorb > 0.001 || poolMask > 0.001) {
        float dryRough = rough;
        rough = ashfoxWetSurfaceRoughness(
          dryRough,
          rainAbsorb,
          0.0,
          poolMask,
          porosity,
          surfHeight,
          uWetTuning.y,
          uWetTuning.z
        );
        float filmCov = 0.0;
        if (uMetalness < 0.5) {
          filmCov = ashfoxWetFilmCoverage(rainAbsorb, poolMask, surfAffinity, hasBasin);
          float filmRough = mix(0.16, uWetTuning.z, poolMask);
          rough = min(rough, mix(dryRough, filmRough, filmCov));
        }
        puddle = poolMask;
        float filmFlat = filmCov * 0.78 * smoothstep(0.6, 0.92, upFacing);
        if (filmFlat > 0.001) {
          n = normalize(mix(n, normalize(vViewNormal), filmFlat));
        }
        if (poolMask > 0.001) {
          float poolFoot = max(length(wpDx.xz), length(wpDy.xz));
          vec3 poolWorldN = ashfoxWetPoolNormal(
            vWorldPos.xz,
            uRippleTime,
            uRainIntensity,
            uWetRippleParams,
            poolFoot
          );
          vec3 poolViewN = normalize(mat3(viewMatrix) * poolWorldN);
          n = normalize(mix(n, poolViewN, poolMask));
        }
      }
    }
    reflectMask = clamp(max(uReflectMask, uIsTransparent), 0.0, 1.0);
    if (uIsTransparent > 0.5) {
      rough = min(rough, 0.08);
    }
  }

  vec3 em = uEmissiveColor * uEmissiveIntensity;
  if (uHasEmissiveMap > 0.5) {
    #ifdef ASHFOX_GBUF_ARR_EMISSIVE
      vec2 emGrid = max(uEmissiveArrGrid, vec2(1.0));
      vec2 emScaled = fract(vUv) * emGrid;
      vec2 emCell = clamp(floor(emScaled), vec2(0.0), emGrid - 1.0);
      float emLayer = dot(emCell, vec2(1.0, emGrid.x));
      vec2 emLocal = emScaled - emCell;
      vec2 emGrad = vUv * emGrid;
      em *= textureGrad(uEmissiveMap, vec3(emLocal, emLayer), dFdx(emGrad), dFdy(emGrad)).rgb;
    #else
      em *= texture(uEmissiveMap, vUv).rgb;
    #endif
  }
  if (uEmissiveVertexColor > 0.5) {
    em *= max(vLampColor, vec3(0.0));
  }
  #ifdef ASHFOX_GBUF_SURFACE
    int surfaceLayer = clamp(int(vAtlasLayer + 0.5), 0, ASHFOX_GBUF_SURFACE - 1);
    em = vAtlasLayer > uSurfaceGlowFrom - 0.5 ? em * surfaceBase.rgb : vec3(0.0);
    em += uSurfaceEmission[surfaceLayer] * surfaceBase.rgb;
  #endif
  float emLuma = max(em.r, max(em.g, em.b));
  float emMask = emLuma > 0.001 ? 1.0 : 0.0;

  vec2 motionUv = ashfoxPostMotionUv(vCurrClip, vPrevClip);
  float reliefWeight = 0.0;
  if (uPomDepthM > 0.0005 && uAlphaTest <= 0.0) {
    vec2 reliefDelta = ashfoxPostReliefMotionUv(
      vCurrViewDir.xy,
      vPrevViewDir.xy,
      uPomDepthM,
      vCurrViewDir.z
    );
    motionUv += reliefDelta;
    reliefWeight = clamp(length(reliefDelta) * 120.0, 0.0, 1.0);
  }
  float reactiveWeight = 0.0;
  if (uFoliage > 0.5) {
    reactiveWeight = 0.65;
  } else if (uIsTransparent > 0.5 || reflectMask > 0.5 || puddle > 0.35) {
    reactiveWeight = 0.6;
  } else if (emMask > 0.5) {
    reactiveWeight = 0.35;
  }

  outDepthNormal = vec4(n, depthM);
  outMaterial = vec4(rough, puddle, reflectMask, ao);
  outEmissive = vec4(em, emMask);
  outVelocity = vec4(motionUv, reactiveWeight, reliefWeight);
}

// @section gtaoFrag
uniform sampler2D uDepthNormalTex;
uniform sampler2D uMaterialTex;
uniform sampler2D uEmissiveTex;
uniform mat4 uInvProj;
uniform vec2 uTexelSize;
uniform int uDirections;
uniform int uSteps;
uniform float uRadiusM;
uniform float uPower;

in vec2 vUv;
out vec4 outColor;

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec4 dn = texture(uDepthNormalTex, vUv);
  float depthM = dn.a;
  if (depthM <= 0.0) {
    outColor = vec4(1.0, 0.0, 0.0, 1.0);
    return;
  }
  vec4 mat = texture(uMaterialTex, vUv);
  vec4 em = texture(uEmissiveTex, vUv);
  // Skip pure water sentinel (reflectMask > 0.5 && staticAo == 0) and emissive cores;
  // keep contact shadows and GTAO on wet/glossy solid stone, stairs, grass and posts.
  if ((mat.b > 0.5 && mat.a < 0.002) || em.a > 0.5) {
    outColor = vec4(1.0, depthM, 0.0, 1.0);
    return;
  }
  vec3 viewPos = ashfoxPostReconstructViewPos(vUv, depthM, uInvProj);
  vec3 viewNormal = ashfoxPostSafeNormalize(dn.rgb);
  float noise = hash12(gl_FragCoord.xy);
  float pxScale = 0.5 / max(uTexelSize.y, 1e-4);
  float radiusPx = clamp((uRadiusM / max(depthM, 0.5)) * pxScale, 2.5, 44.0);
  float contactRadiusM = min(0.42, uRadiusM * 0.28);
  float contactPx = clamp((contactRadiusM / max(depthM, 0.35)) * pxScale, 1.5, 14.0);

  float occSum = 0.0;
  float contactSum = 0.0;
  float dirs = float(max(uDirections, 1));
  float steps = float(max(uSteps, 1));
  float maxDz = uRadiusM * 1.15;
  for (int d = 0; d < 8; d++) {
    if (d >= uDirections) break;
    float angle = (float(d) + noise) * (3.14159265 / dirs);
    vec2 dir2 = vec2(cos(angle), sin(angle));
    // Track maximum horizon per side to preserve tight crevice grounding without far-wall dilution.
    float maxPos = 0.0;
    float maxNeg = 0.0;
    for (int s = 1; s <= 4; s++) {
      if (s > uSteps) break;
      float frac = (float(s) - 0.35 + noise * 0.25) / steps;
      vec2 offsetUv = dir2 * (radiusPx * frac) * uTexelSize;
      vec2 uvPos = clamp(vUv + offsetUv, vec2(0.0), vec2(1.0));
      vec2 uvNeg = clamp(vUv - offsetUv, vec2(0.0), vec2(1.0));
      vec4 dnPos = texture(uDepthNormalTex, uvPos);
      vec4 dnNeg = texture(uDepthNormalTex, uvNeg);
      if (dnPos.a > 0.0 && abs(dnPos.a - depthM) < maxDz) {
        vec3 delta = ashfoxPostReconstructViewPos(uvPos, dnPos.a, uInvProj) - viewPos;
        float nd = max(dot(viewNormal, ashfoxPostSafeNormalize(delta)), 0.0);
        maxPos = max(maxPos, ashfoxPostGtaoSliceOccl(viewNormal, delta, uRadiusM, 0.06) * (0.55 + 0.45 * nd));
      }
      if (dnNeg.a > 0.0 && abs(dnNeg.a - depthM) < maxDz) {
        vec3 delta = ashfoxPostReconstructViewPos(uvNeg, dnNeg.a, uInvProj) - viewPos;
        float nd = max(dot(viewNormal, ashfoxPostSafeNormalize(delta)), 0.0);
        maxNeg = max(maxNeg, ashfoxPostGtaoSliceOccl(viewNormal, delta, uRadiusM, 0.06) * (0.55 + 0.45 * nd));
      }
    }
    occSum += 0.5 * (maxPos + maxNeg);
    // Metric short-range contact shadow trace for grass roots, stair risers and lamp posts.
    float cMax = 0.0;
    vec2 cOff = dir2 * contactPx * uTexelSize;
    for (int side = -1; side <= 1; side += 2) {
      vec2 cUv = clamp(vUv + cOff * float(side), vec2(0.0), vec2(1.0));
      vec4 cDn = texture(uDepthNormalTex, cUv);
      if (cDn.a > 0.0 && abs(cDn.a - depthM) < contactRadiusM * 1.15) {
        vec3 cDelta = ashfoxPostReconstructViewPos(cUv, cDn.a, uInvProj) - viewPos;
        float cDist = length(cDelta);
        if (cDist > 0.008 && cDist < contactRadiusM) {
          float cCos = max(dot(viewNormal, cDelta / cDist) - 0.12, 0.0);
          float cFall = 1.0 - smoothstep(contactRadiusM * 0.25, contactRadiusM, cDist);
          cMax = max(cMax, cCos * cFall);
        }
      }
    }
    contactSum += cMax;
  }
  float macroAo = 1.0 - clamp((occSum / dirs) * 1.15, 0.0, 1.0);
  float contactAo = 1.0 - clamp((contactSum / dirs) * 1.35, 0.0, 1.0);
  // Combine macro GTAO and metric contact shadow once via min (no double-darkening multiplication).
  // Static AO (mat.a) is already applied in the forward material pass.
  float ao = min(macroAo, contactAo);
  ao = pow(clamp(ao, 0.0, 1.0), uPower);
  outColor = vec4(ao, depthM, 0.0, 1.0);
}

// @section gtaoBlurFrag
uniform sampler2D uGtaoTex;
uniform sampler2D uDepthNormalTex;
uniform sampler2D uMaterialTex;
uniform sampler2D uEmissiveTex;
uniform vec2 uAxis;
uniform vec2 uTexelSize;
uniform float uRadiusM;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec4 centerGtao = texture(uGtaoTex, vUv);
  vec4 centerDn = texture(uDepthNormalTex, vUv);
  if (centerDn.a <= 0.0) {
    outColor = vec4(1.0, 0.0, 0.0, 1.0);
    return;
  }
  vec4 centerMat = texture(uMaterialTex, vUv);
  vec4 centerEm = texture(uEmissiveTex, vUv);
  if ((centerMat.b > 0.5 && centerMat.a < 0.002) || centerEm.a > 0.5) {
    outColor = vec4(1.0, centerDn.a, 0.0, 1.0);
    return;
  }
  float sum = centerGtao.r;
  float total = 1.0;
  float sigmaM = max(0.08, centerDn.a * 0.032);
  float disoccLimit = max(0.18, min(uRadiusM * 0.65, centerDn.a * 0.08));
  for (int i = -2; i <= 2; i++) {
    if (i == 0) continue;
    vec2 tapUv = clamp(vUv + uAxis * uTexelSize * float(i), vec2(0.0), vec2(1.0));
    vec4 tapDn = texture(uDepthNormalTex, tapUv);
    if (tapDn.a <= 0.0 || abs(tapDn.a - centerDn.a) > disoccLimit) continue;
    vec4 tapMat = texture(uMaterialTex, tapUv);
    vec4 tapEm = texture(uEmissiveTex, tapUv);
    if ((tapMat.b > 0.5 && tapMat.a < 0.002) || tapEm.a > 0.5) continue;
    float w = ashfoxPostBilateralWeight(centerDn.a, tapDn.a, centerDn.rgb, tapDn.rgb, sigmaM, 16.0);
    w *= (abs(i) == 1) ? 0.72 : 0.35;
    sum += texture(uGtaoTex, tapUv).r * w;
    total += w;
  }
  outColor = vec4(sum / max(total, 1e-4), centerDn.a, 0.0, 1.0);
}

// @section ssrFrag
uniform sampler2D uSceneColorTex;
uniform sampler2D uDepthNormalTex;
uniform sampler2D uMaterialTex;
uniform sampler2D uEmissiveTex;
uniform sampler2D uHistoryTex;
uniform sampler2D uVelocityTex;
uniform mat4 uProj;
uniform mat4 uInvProj;
uniform vec2 uTexelSize;
uniform int uSteps;
uniform float uMaxDistM;
uniform float uHistoryValid;
uniform float uHistoryAlpha;
uniform int uUseHistory;
uniform vec3 uEnvHorizon;
uniform vec3 uEnvZenith;
uniform float uEnvStorm;
uniform float uEnvCloudCover;
uniform float uEnvDaylight;
uniform mat4 uInvView;
#ifdef ASHFOX_VOXEL_DDA_AVAILABLE
uniform vec3 uRaySunDir;
uniform vec3 uRaySunColor;
#endif

in vec2 vUv;
out vec4 outColor;

vec2 projectViewToUv(vec3 viewPos, mat4 proj) {
  vec4 clip = proj * vec4(viewPos, 1.0);
  if (abs(clip.w) < 1e-5) return vec2(-1.0);
  return (clip.xy / clip.w) * 0.5 + 0.5;
}

void main() {
  vec4 dn = texture(uDepthNormalTex, vUv);
  float depthM = dn.a;
  if (depthM <= 0.0) {
    outColor = vec4(0.0);
    return;
  }
  vec4 mat = texture(uMaterialTex, vUv);
  float rough = mat.r;
  float puddle = mat.g;
  float reflectMask = mat.b;
  vec3 viewPos = ashfoxPostReconstructViewPos(vUv, depthM, uInvProj);
  vec3 viewNorm = ashfoxPostSafeNormalize(dn.rgb);
  vec3 viewDir = ashfoxPostSafeNormalize(viewPos);
  float cosTheta = max(dot(-viewDir, viewNorm), 0.0);
  float reflWeight = ashfoxPostSsrWeight(rough, puddle, reflectMask, cosTheta);
  if (puddle <= 0.001 && reflWeight < 0.015) {
    outColor = vec4(0.0);
    return;
  }

  vec3 reflDir = reflect(viewDir, viewNorm);
  vec3 wRefl = ashfoxPostSafeNormalize(mat3(uInvView) * reflDir);
  float effRough = rough;
  vec3 envMiss = ashfoxPostStormEnvRadiance(
    wRefl,
    uEnvHorizon,
    uEnvZenith,
    uEnvStorm,
    uEnvCloudCover,
    uEnvDaylight,
    puddle > 0.001 ? 0.02 : effRough
  );
  vec3 currColor = vec3(0.0);
  float hitConf = 0.0;
  float hitEmissive = 0.0;

  if (reflDir.z < 0.95) {
    float invSteps = 1.0 / float(max(uSteps, 1));
    vec3 rayPos = viewPos + viewNorm * max(0.18, depthM * 0.012);
    float prevT = 0.0;
    bool hit = false;
    vec2 bestUv = vec2(-1.0);
    for (int i = 1; i <= 40; i++) {
      if (i > uSteps) break;
      float frac = float(i) * invSteps;
      float t = 0.25 + uMaxDistM * frac * frac;
      float thicknessM = max(0.55, (t - prevT) * 1.65);
      vec3 samplePos = rayPos + reflDir * t;
      float rayDepthM = -samplePos.z;
      if (rayDepthM <= 0.05) break;
      vec2 hitUv = projectViewToUv(samplePos, uProj);
      if (hitUv.x < 0.0 || hitUv.x > 1.0 || hitUv.y < 0.0 || hitUv.y > 1.0) break;
      vec4 hitDn = texture(uDepthNormalTex, hitUv);
      float valid = ashfoxPostSsrHitValid(
        hitDn.a,
        rayDepthM,
        thicknessM,
        dot(ashfoxPostSafeNormalize(hitDn.rgb), reflDir)
      );
      if (valid > 0.5) {
        float lo = prevT;
        float hi = t;
        bestUv = hitUv;
        for (int b = 0; b < 4; b++) {
          float mid = 0.5 * (lo + hi);
          vec3 mp = rayPos + reflDir * mid;
          vec2 muv = projectViewToUv(mp, uProj);
          if (muv.x >= 0.0 && muv.x <= 1.0 && muv.y >= 0.0 && muv.y <= 1.0) {
            vec4 mdn = texture(uDepthNormalTex, muv);
            if (mdn.a > 0.0 && -mp.z >= mdn.a) {
              hi = mid;
              bestUv = muv;
            } else {
              lo = mid;
            }
          } else {
            hi = mid;
          }
        }
        hit = true;
        break;
      }
      prevT = t;
    }
    if (hit) {
      float fade = ashfoxPostSsrEdgeFade(bestUv, 0.08);
      vec3 hitRgb = texture(uSceneColorTex, bestUv).rgb;
      vec4 hitEm = texture(uEmissiveTex, bestUv);
      hitEmissive = hitEm.a;
      if (hitEm.a > 0.5) {
        hitRgb = max(hitRgb, hitEm.rgb);
      }
      currColor = hitRgb;
      hitConf = fade;
    } else if (wRefl.y > -0.05) {
      // Sample live rendered sky/cloud deck along world-space upper reflection ray.
      vec2 skyUv = projectViewToUv(viewPos + reflDir * 240.0, uProj);
      if (skyUv.x > 0.0 && skyUv.x < 1.0 && skyUv.y > 0.0 && skyUv.y < 1.0) {
        float skyFade = ashfoxPostSsrEdgeFade(skyUv, 0.10) * smoothstep(-0.05, 0.10, wRefl.y);
        float blurR = (puddle > 0.001 ? 0.01 : effRough) * 0.045;
        vec3 skyAcc = vec3(0.0);
        float skyW = 0.0;
        vec2 offsets[5];
        offsets[0] = vec2(0.0);
        offsets[1] = vec2(blurR, 0.0);
        offsets[2] = vec2(-blurR, 0.0);
        offsets[3] = vec2(0.0, blurR * 0.75);
        offsets[4] = vec2(0.0, -blurR * 0.75);
        for (int k = 0; k < 5; k++) {
          vec2 suv = clamp(skyUv + offsets[k], vec2(0.0), vec2(1.0));
          if (texture(uDepthNormalTex, suv).a <= 0.0) {
            float wk = k == 0 ? 2.0 : 1.0;
            skyAcc += texture(uSceneColorTex, suv).rgb * wk;
            skyW += wk;
          }
        }
        if (skyW > 0.0) {
          currColor = skyAcc / skyW;
          hitConf = skyFade;
        }
      }
    }
  }
#ifdef ASHFOX_VOXEL_DDA_AVAILABLE
  // Priority order: SSR hit, resident 1 m DDA miss recovery, remaining sky/storm env.
  if (uAshfoxRayReady > 0.5 && uAshfoxRayMaxSteps > 0 && hitConf < 0.99) {
    vec3 wOrigin = (uInvView * vec4(viewPos + viewNorm * max(0.14, depthM * 0.012), 1.0)).xyz;
    vec3 hAlb;
    vec3 hEm;
    vec3 hN;
    float hDist;
    int st = ashfoxTraceVoxelDda(wOrigin, wRefl, uAshfoxRayMaxReach, 0.06, hAlb, hEm, hN, hDist);
    if (st == 2) {
      vec3 voxelCol = ashfoxShadeVoxelRayHit(hAlb, hEm, hN, uRaySunDir, uRaySunColor);
      float distFade = 1.0 - smoothstep(uAshfoxRayMaxReach * 0.72, uAshfoxRayMaxReach, hDist);
      float ddaW = (1.0 - hitConf) * distFade * 0.88;
      float totW = hitConf + ddaW;
      if (totW > 1e-4) {
        currColor = (currColor * hitConf + voxelCol * ddaW) / totW;
        hitConf = totW;
      }
    }
  }
#endif
  // Single energy budget for pooled water films: unresolved misses strictly retain live sky radiance.
  if (puddle > 0.001) {
    currColor = currColor * hitConf + envMiss * max(0.0, 1.0 - hitConf);
  }

  vec3 resolved = currColor;
  if (uUseHistory != 0 && uHistoryValid > 0.5 && hitEmissive < 0.5) {
    vec2 motionUv = texture(uVelocityTex, vUv).xy;
    vec2 prevUv = vUv + motionUv;
    bool inBounds = prevUv.x >= 0.0 && prevUv.x <= 1.0 && prevUv.y >= 0.0 && prevUv.y <= 1.0;
    if (inBounds) {
      vec4 prev = texture(uHistoryTex, prevUv);
      vec3 minC = currColor;
      vec3 maxC = currColor;
      vec3 n0 = texture(uSceneColorTex, clamp(vUv + vec2(uTexelSize.x, 0.0), vec2(0.0), vec2(1.0))).rgb;
      vec3 n1 = texture(uSceneColorTex, clamp(vUv - vec2(uTexelSize.x, 0.0), vec2(0.0), vec2(1.0))).rgb;
      vec3 n2 = texture(uSceneColorTex, clamp(vUv + vec2(0.0, uTexelSize.y), vec2(0.0), vec2(1.0))).rgb;
      vec3 n3 = texture(uSceneColorTex, clamp(vUv - vec2(0.0, uTexelSize.y), vec2(0.0), vec2(1.0))).rgb;
      minC = min(minC, min(min(n0, n1), min(n2, n3)));
      maxC = max(maxC, max(max(n0, n1), max(n2, n3)));
      vec3 clampedPrev = ashfoxPostClipAabb(minC, maxC, prev.rgb);
      float alpha = ashfoxPostHistoryWeight(prev.a > 0.0 ? depthM : 0.0, depthM, uHistoryAlpha, uHistoryValid);
      resolved = mix(clampedPrev, currColor, alpha);
    }
  }

  if (puddle > 0.001) {
    // Separate optical reflectance (coverage * dielectric Fresnel) from hit confidence.
    outColor = vec4(resolved, puddle * ashfoxPostWaterFresnel(cosTheta));
  } else {
    outColor = vec4(resolved, reflWeight * hitConf);
  }
}

// @section bloomExtractFrag
uniform sampler2D uEmissiveTex;
uniform sampler2D uSceneColorTex;
uniform sampler2D uExposureTex;
uniform float uThreshold;
uniform float uKnee;
uniform float uSceneThreshold;
uniform float uSceneKnee;
uniform int uUseAutoExposure;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec4 em = texture(uEmissiveTex, vUv);
  // Emissive buffer isolates authored lamps/cores, so warm lantern halos glow cleanly with zero sky milkiness.
  vec3 emBloom = ashfoxPostBloomThreshold(em.rgb * em.a, uThreshold, uKnee) * 2.25;
  vec3 sceneRgb = max(texture(uSceneColorTex, vUv).rgb, vec3(0.0));
  // Threshold in exposed linear space so dry diffuse walls (<= 1.0 exposed white) stay out of bloom.
  float expScale = uUseAutoExposure != 0
    ? max(texelFetch(uExposureTex, ivec2(0, 0), 0).b, 1e-4)
    : 1.0;
  vec3 sceneBloom = ashfoxPostBloomThreshold(sceneRgb * expScale, uSceneThreshold, uSceneKnee) / expScale * 0.65;
  vec3 bloom = emBloom + sceneBloom;
  // Gentle firefly damper preserves true HDR peak hierarchy (no 1/(1+luma) flattening of lamps/sun).
  float bLum = ashfoxPostLuma(bloom);
  bloom *= 1.0 / (1.0 + bLum * 0.05);
  float peak = max(bloom.r, max(bloom.g, bloom.b));
  if (peak > 14.0) bloom *= 14.0 / peak;
  outColor = vec4(bloom, 1.0);
}

// @section bloomDownFrag
// Dual-Kawase 5-tap downsample (pooled mip pyramid, allocated once).
uniform sampler2D uSourceTex;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 o = uTexelSize;
  vec3 sum = texture(uSourceTex, vUv).rgb * 4.0;
  sum += texture(uSourceTex, clamp(vUv + vec2(-o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
  sum += texture(uSourceTex, clamp(vUv + vec2(o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
  sum += texture(uSourceTex, clamp(vUv + vec2(-o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
  sum += texture(uSourceTex, clamp(vUv + vec2(o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
  outColor = vec4(sum * 0.125, 1.0);
}

// @section bloomUpFrag
// Energy-normalized Dual-Kawase 8-tap tent upsample accumulated into pooled mip base.
uniform sampler2D uSourceTex;
uniform sampler2D uBaseTex;
uniform vec2 uTexelSize;
uniform float uBlendWeight;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 o = uTexelSize;
  vec3 s = texture(uSourceTex, clamp(vUv + vec2(-o.x * 2.0, 0.0), vec2(0.0), vec2(1.0))).rgb;
  s += texture(uSourceTex, clamp(vUv + vec2(-o.x, o.y), vec2(0.0), vec2(1.0))).rgb * 2.0;
  s += texture(uSourceTex, clamp(vUv + vec2(0.0, o.y * 2.0), vec2(0.0), vec2(1.0))).rgb;
  s += texture(uSourceTex, clamp(vUv + vec2(o.x, o.y), vec2(0.0), vec2(1.0))).rgb * 2.0;
  s += texture(uSourceTex, clamp(vUv + vec2(o.x * 2.0, 0.0), vec2(0.0), vec2(1.0))).rgb;
  s += texture(uSourceTex, clamp(vUv + vec2(o.x, -o.y), vec2(0.0), vec2(1.0))).rgb * 2.0;
  s += texture(uSourceTex, clamp(vUv + vec2(0.0, -o.y * 2.0), vec2(0.0), vec2(1.0))).rgb;
  s += texture(uSourceTex, clamp(vUv + vec2(-o.x, -o.y), vec2(0.0), vec2(1.0))).rgb * 2.0;
  vec3 base = texture(uBaseTex, vUv).rgb;
  // Energy-balanced additive Dual-Kawase tent reconstruction preserves small lantern cores & smooth wide halos.
  float w = clamp(uBlendWeight, 0.0, 1.0);
  outColor = vec4(base * (1.0 - 0.18 * w) + s * (1.0 / 12.0) * (0.78 * w), 1.0);
}

// @section lumaInitFrag
uniform sampler2D uSceneColorTex;
uniform sampler2D uShaftTex;
uniform vec2 uTexelSize;
uniform float uMinLum;
uniform float uMaxLum;
uniform float uVignetteWeight;
uniform float uShaftIntensity;
uniform int uUseShafts;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 o = uTexelSize * 0.5;
  float sumLog = 0.0;
  float sumW = 0.0;
  for (int y = 0; y < 2; y++) {
    for (int x = 0; x < 2; x++) {
      vec2 suv = clamp(vUv + vec2(float(x) - 0.5, float(y) - 0.5) * o * 2.0, vec2(0.0), vec2(1.0));
      vec4 s = texture(uSceneColorTex, suv);
      float w = ashfoxPostLuminanceWeight(suv, s.a, uVignetteWeight);
      if (w > 0.0) {
        vec3 lin = s.a > 1e-5 ? s.rgb / s.a : vec3(0.0);
        if (uUseShafts != 0) {
          lin += max(texture(uShaftTex, suv).rgb, vec3(0.0)) * uShaftIntensity;
        }
        // Down-weight isolated HDR glare spikes so camera cuts across lanterns meter steadily.
        float lumPeak = ashfoxPostLuma(max(lin, vec3(0.0)));
        float spikeWeight = w / (1.0 + max(0.0, lumPeak - 3.0) * 0.25);
        sumLog += ashfoxPostLogLum(lin, uMinLum, uMaxLum) * spikeWeight;
        sumW += spikeWeight;
      }
    }
  }
  outColor = vec4(sumLog, sumW, 0.0, 1.0);
}

// @section lumaDownFrag
uniform sampler2D uLumaTex;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 sum = vec2(0.0);
  for (int y = -2; y < 2; y++) {
    for (int x = -2; x < 2; x++) {
      vec2 suv = clamp(vUv + (vec2(float(x), float(y)) + 0.5) * uTexelSize, vec2(0.0), vec2(1.0));
      sum += texture(uLumaTex, suv).rg;
    }
  }
  outColor = vec4(sum, 0.0, 1.0);
}

// @section lumaAdaptFrag
uniform sampler2D uLumaTex;
uniform sampler2D uPrevExposureTex;
uniform float uKeyValue;
uniform float uCompEv;
uniform float uMinEv;
uniform float uMaxEv;
uniform float uBrightSpeed;
uniform float uDarkSpeed;
uniform float uDtSeconds;
uniform float uManualEv;
uniform int uAutoExposure;
uniform int uReset;

in vec2 vUv;
out vec4 outColor;

void main() {
  if (uAutoExposure == 0) {
    float mul = exp2(uManualEv);
    outColor = vec4(uManualEv, uManualEv, mul, mul);
    return;
  }
  vec2 luma = vec2(0.0);
  for (int y = 0; y < 4; y++) {
    for (int x = 0; x < 4; x++) {
      luma += texelFetch(uLumaTex, ivec2(x, y), 0).rg;
    }
  }
  float avgLogLum = luma.g > 1e-4 ? (luma.r / luma.g) : log(max(uKeyValue, 1e-4));
  // Anchor auto-exposure around authored intent with gentle bounded adaptation.
  float anchorEv = clamp(uManualEv, uMinEv, uMaxEv);
  float evLo = max(uMinEv, anchorEv - 1.25);
  float evHi = min(uMaxEv, anchorEv + 0.45);
  float meteredEv = ashfoxPostTargetEv(avgLogLum, uKeyValue, uCompEv, uMinEv, uMaxEv);
  float targetEv = clamp(mix(anchorEv, meteredEv, 0.42), evLo, evHi);
  vec4 prev = texelFetch(uPrevExposureTex, ivec2(0, 0), 0);
  float adaptedEv;
  float prevMul;
  if (uReset != 0) {
    adaptedEv = targetEv;
    prevMul = exp2(targetEv);
  } else {
    adaptedEv = ashfoxPostAdaptEv(prev.r, targetEv, uDtSeconds, uBrightSpeed, uDarkSpeed, evLo, evHi);
    prevMul = max(prev.b, 1e-6);
  }
  outColor = vec4(adaptedEv, targetEv, exp2(adaptedEv), prevMul);
}

// @section taaFrag
uniform sampler2D uSceneColorTex;
uniform sampler2D uTaaHistoryTex;
uniform sampler2D uDepthNormalTex;
uniform sampler2D uVelocityTex;
uniform sampler2D uExposureTex;
uniform sampler2D uShaftTex;
uniform vec2 uTexelSize;
uniform vec2 uJitterUv;
uniform vec2 uShaftHalfTexel;
uniform float uShaftSigmaM;
uniform float uShaftIntensity;
uniform float uCameraFar;
uniform float uHistoryValid;
uniform float uBaseAlpha;
uniform int uUseTaa;
uniform int uUseShafts;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 currUv = vUv + uJitterUv;
  vec3 curr = max(texture(uSceneColorTex, currUv).rgb, vec3(0.0));
  float currDepth = texture(uDepthNormalTex, vUv).a;
  vec3 shaftAdd = vec3(0.0);
  if (uUseShafts != 0) {
    float shaftDepth = currDepth > 0.0 ? currDepth : uCameraFar;
    shaftAdd = ashfoxSampleHalfResShafts(
      uShaftTex,
      currUv,
      shaftDepth,
      uShaftHalfTexel,
      uShaftSigmaM,
      uShaftIntensity
    );
    curr += shaftAdd;
  }
  if (uUseTaa == 0 || uHistoryValid < 0.5) {
    outColor = vec4(curr, currDepth);
    return;
  }

  // 5-tap cross velocity dilation + Karis-weighted YCoCg variance box (low bandwidth at 1080p).
  vec2 bestUv = vUv;
  float bestDepth = currDepth > 0.0 ? currDepth : 1e6;
  vec3 cy0 = ashfoxPostRgbToYCoCg(curr);
  float kw0 = 1.0 / (1.0 + max(cy0.x, 0.0));
  vec3 m1 = cy0 * kw0;
  vec3 m2 = cy0 * cy0 * kw0;
  float wSum = kw0;
  vec3 minY = cy0;
  vec3 maxY = cy0;

  vec2 ofsX = vec2(uTexelSize.x, 0.0);
  vec2 ofsY = vec2(0.0, uTexelSize.y);
  vec2 uv0 = vUv - ofsX;
  vec2 uv1 = vUv + ofsX;
  vec2 uv2 = vUv - ofsY;
  vec2 uv3 = vUv + ofsY;

  float d0 = texture(uDepthNormalTex, uv0).a;
  if (d0 > 0.0 && d0 < bestDepth) { bestDepth = d0; bestUv = uv0; }
  float d1 = texture(uDepthNormalTex, uv1).a;
  if (d1 > 0.0 && d1 < bestDepth) { bestDepth = d1; bestUv = uv1; }
  float d2 = texture(uDepthNormalTex, uv2).a;
  if (d2 > 0.0 && d2 < bestDepth) { bestDepth = d2; bestUv = uv2; }
  float d3 = texture(uDepthNormalTex, uv3).a;
  if (d3 > 0.0 && d3 < bestDepth) { bestDepth = d3; bestUv = uv3; }

  vec3 c0 = max(texture(uSceneColorTex, currUv - ofsX).rgb, vec3(0.0)) + shaftAdd;
  vec3 c1 = max(texture(uSceneColorTex, currUv + ofsX).rgb, vec3(0.0)) + shaftAdd;
  vec3 c2 = max(texture(uSceneColorTex, currUv - ofsY).rgb, vec3(0.0)) + shaftAdd;
  vec3 c3 = max(texture(uSceneColorTex, currUv + ofsY).rgb, vec3(0.0)) + shaftAdd;

  vec3 y0 = ashfoxPostRgbToYCoCg(c0); float k0 = 1.0 / (1.0 + max(y0.x, 0.0));
  vec3 y1 = ashfoxPostRgbToYCoCg(c1); float k1 = 1.0 / (1.0 + max(y1.x, 0.0));
  vec3 y2 = ashfoxPostRgbToYCoCg(c2); float k2 = 1.0 / (1.0 + max(y2.x, 0.0));
  vec3 y3 = ashfoxPostRgbToYCoCg(c3); float k3 = 1.0 / (1.0 + max(y3.x, 0.0));

  m1 += y0 * k0 + y1 * k1 + y2 * k2 + y3 * k3;
  m2 += y0 * y0 * k0 + y1 * y1 * k1 + y2 * y2 * k2 + y3 * y3 * k3;
  wSum += k0 + k1 + k2 + k3;
  minY = min(minY, min(min(y0, y1), min(y2, y3)));
  maxY = max(maxY, max(max(y0, y1), max(y2, y3)));

  vec3 mu = m1 / max(wSum, 1e-4);
  vec3 sigma = sqrt(max(m2 / max(wSum, 1e-4) - mu * mu, vec3(0.0)));
  vec3 boxMin = max(minY, mu - sigma * 1.25);
  vec3 boxMax = min(maxY, mu + sigma * 1.25);

  vec4 vel = texture(uVelocityTex, bestUv);
  vec2 prevUv = vUv + vel.xy;
  int oob = (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) ? 1 : 0;
  vec4 hist = oob == 0 ? texture(uTaaHistoryTex, prevUv) : vec4(curr, currDepth);
  vec4 expState = texelFetch(uExposureTex, ivec2(0, 0), 0);
  float alpha = ashfoxPostTaaAlpha(
    uBaseAlpha,
    vel.b,
    vel.a,
    hist.a,
    currDepth,
    expState.a,
    expState.b,
    uHistoryValid,
    oob
  );
  vec3 resolved = ashfoxPostTaaResolve(curr, hist.rgb, boxMin, boxMax, alpha);
  outColor = vec4(resolved, currDepth);
}

// @section compositeFrag
uniform sampler2D uSceneColorTex;
uniform sampler2D uDepthNormalTex;
uniform sampler2D uMaterialTex;
uniform sampler2D uEmissiveTex;
uniform sampler2D uGtaoTex;
uniform sampler2D uSsrTex;
uniform sampler2D uBloomTex;
uniform sampler2D uHistoryTex;
uniform sampler2D uVelocityTex;
uniform sampler2D uTaaTex;
uniform sampler2D uExposureTex;
uniform sampler2D uShaftTex;
uniform vec2 uShaftHalfTexel;
uniform float uShaftSigmaM;
uniform float uShaftIntensity;
uniform float uCameraFar;
uniform float uExposureMul;
uniform float uBloomIntensity;
uniform float uIndirectShare;
uniform float uVignetteStrength;
uniform float uEffectWeight;
uniform float uGradeSaturation;
uniform float uGradeShadowFade;
uniform float uGradeHighlightFade;
uniform float uGradeContrast;
uniform mat4 uInvProj;
uniform mat4 uInvView;
uniform vec3 uEnvHorizon;
uniform vec3 uEnvZenith;
uniform float uEnvStorm;
uniform float uEnvCloudCover;
uniform float uEnvDaylight;
uniform float uEnvIntensity;
uniform int uUseGtao;
uniform int uUseSsr;
uniform int uUseBloom;
uniform int uUseAgx;
uniform int uUseTaa;
uniform int uUseAutoExposure;
uniform int uUseShafts;
uniform int uDebugView;

in vec2 vUv;
out vec4 outColor;

#ifdef ASHFOX_SHOCKS
uniform vec4 uShockRows[8];
uniform sampler2D uShockDepth;
uniform bool uShockReversed;
float shockDepth(ivec2 px) {
  float raw = texelFetch(uShockDepth, px, 0).r;
  if (uShockReversed ? raw == 0.0 : raw == 1.0) return 0.0;
  float ndc = uShockReversed ? raw : raw * 2.0 - 1.0;
  vec4 view = uInvProj * vec4(0.0, 0.0, ndc, 1.0);
  return -view.z / view.w;
}
// Intersect both pixel rays with the posed ring plane. A closer surface on
// either ray vetoes the displacement. Fetch one texel to avoid edge bleed.
vec2 shockUv() {
  vec2 size = vec2(textureSize(uShockDepth, 0));
  float depth = shockDepth(ivec2(vUv * size));
  vec3 ray = ashfoxPostReconstructViewPos(vUv, 1.0, uInvProj);
  for (int i = 0; i < 8; i += 2) {
    vec4 ring = uShockRows[i], plane = uShockRows[i+1];
    if (ring.w <= 0.0) break;
    float denom = dot(ray, plane.xyz);
    if (abs(denom) < 1e-5) continue;
    float offset = dot(ring.xyz, plane.xyz);
    float t = offset / denom;
    if (t <= 0.0 || depth <= 0.0 || depth + 0.002 < t) continue;
    vec3 radial = ray*t - ring.xyz;
    float band = 1.0 - smoothstep(0.0, 0.22, abs(length(radial)/ring.w - 0.85));
    if (band <= 0.0) continue;
    vec2 dir = radial.xy + ray.xy*radial.z;
    vec2 shift = dir / max(length(dir), 1e-5) * plane.w * band;
    ivec2 px = ivec2(clamp(floor(vUv*size + shift), vec2(0.0), size-1.0));
    vec2 tap = (vec2(px)+0.5)/size;
    vec3 sourceRay = ashfoxPostReconstructViewPos(tap, 1.0, uInvProj);
    float sourceDepth = shockDepth(px);
    float tapDenom = dot(sourceRay, plane.xyz);
    if (tapDenom * denom > 0.0 && sourceDepth > 0.0 && sourceDepth + 0.002 >= offset / tapDenom) return tap;
  }
  return vUv;
}
#endif

void main() {
  vec4 dn = texture(uDepthNormalTex, vUv);
  vec2 sceneUv = vUv;
#ifdef ASHFOX_SHOCKS
  if (uDebugView == 0) sceneUv = shockUv();
#endif
  vec4 scene = texture(uSceneColorTex, sceneUv);
  vec4 mat = texture(uMaterialTex, vUv);
  vec4 em = texture(uEmissiveTex, vUv);
  float ao = uUseGtao != 0 ? texture(uGtaoTex, vUv).r : 1.0;
  vec4 ssr = uUseSsr != 0 ? texture(uSsrTex, vUv) : vec4(0.0);
  vec3 bloom = uUseBloom != 0 ? texture(uBloomTex, vUv).rgb : vec3(0.0);

  if (uDebugView == 1) {
    float d = dn.a > 0.0 ? clamp(dn.a / 80.0, 0.0, 1.0) : 0.0;
    outColor = vec4(ashfoxPostLinearToSrgb(vec3(d)), 1.0);
    return;
  }
  if (uDebugView == 2) {
    outColor = vec4(ashfoxPostLinearToSrgb(clamp(dn.rgb * 0.5 + 0.5, 0.0, 1.0)), 1.0);
    return;
  }
  if (uDebugView == 3) {
    outColor = vec4(ashfoxPostLinearToSrgb(vec3(mat.r)), 1.0);
    return;
  }
  if (uDebugView == 4) {
    outColor = vec4(ashfoxPostLinearToSrgb(vec3(mat.g)), 1.0);
    return;
  }
  if (uDebugView == 5) {
    outColor = vec4(ashfoxPostLinearToSrgb(clamp(em.rgb * em.a, 0.0, 1.0)), 1.0);
    return;
  }
  if (uDebugView == 6) {
    outColor = vec4(ashfoxPostLinearToSrgb(vec3(ao)), 1.0);
    return;
  }
  if (uDebugView == 7) {
    outColor = vec4(ashfoxPostLinearToSrgb(clamp(ssr.rgb * ssr.a, 0.0, 1.0)), 1.0);
    return;
  }
  if (uDebugView == 8) {
    outColor = vec4(ashfoxPostLinearToSrgb(clamp(bloom, 0.0, 1.0)), 1.0);
    return;
  }
  if (uDebugView == 9) {
    vec4 hist = texture(uHistoryTex, vUv);
    outColor = vec4(ashfoxPostLinearToSrgb(clamp(hist.rgb, 0.0, 1.0)), 1.0);
    return;
  }
  if (uDebugView == 10) {
    vec4 vel = texture(uVelocityTex, vUv);
    outColor = vec4(ashfoxPostLinearToSrgb(clamp(vec3(abs(vel.xy) * 20.0, 0.0), 0.0, 1.0)), 1.0);
    return;
  }
  if (uDebugView == 11) {
    vec3 taaC = texture(uTaaTex, vUv).rgb;
    outColor = vec4(ashfoxPostLinearToSrgb(clamp(taaC, 0.0, 1.0)), 1.0);
    return;
  }
  if (uDebugView == 12) {
    vec4 vel = texture(uVelocityTex, vUv);
    outColor = vec4(ashfoxPostLinearToSrgb(clamp(vec3(vel.b, vel.a, 0.0), 0.0, 1.0)), 1.0);
    return;
  }

  // Unpremultiply before tone-mapping and OETF so transparent pixels stay valid premultiplied sRGB.
  vec3 raw = uUseTaa != 0
    ? texture(uTaaTex, sceneUv).rgb
    : (scene.a > 1e-5 ? scene.rgb / scene.a : vec3(0.0));
  if (uUseTaa == 0 && uUseShafts != 0) {
    float shaftDepth = dn.a > 0.0 ? dn.a : uCameraFar;
    raw += ashfoxSampleHalfResShafts(
      uShaftTex,
      vUv,
      shaftDepth,
      uShaftHalfTexel,
      uShaftSigmaM,
      uShaftIntensity
    );
  }
  // Single AgX display transform with one luminance-dependent filmic grade response.
  // No bloom chroma exponent hack, no competing saturation boost, no black-floor lift.
  float expMul = uUseAutoExposure != 0
    ? texelFetch(uExposureTex, ivec2(0, 0), 0).b
    : uExposureMul;
  vec3 emOut = max(em.rgb, vec3(0.0)) * em.a;
  vec3 lit = ashfoxPostApplyGtao(raw, emOut, ao, uIndirectShare);
  // Replace only the specular share on non-water, non-emissive surfaces so direct light and
  // emission remain intact; water reflections are reserved strictly for the water shader.
  bool isWaterPx = (mat.b > 0.5 && mat.a < 0.002);
  if (uUseSsr != 0 && !isWaterPx && em.a <= 0.5 && (mat.g > 0.001 || ssr.a > 0.001)) {
    vec3 unreflected = lit;
    vec3 nonEm = max(lit - emOut, vec3(0.0));
    vec3 viewPos = dn.a > 0.0 ? ashfoxPostReconstructViewPos(vUv, dn.a, uInvProj) : vec3(0.0, 0.0, -1.0);
    vec3 viewNorm = ashfoxPostSafeNormalize(dn.rgb);
    vec3 viewDir = ashfoxPostSafeNormalize(viewPos);
    vec3 reflDir = reflect(viewDir, viewNorm);
    vec3 wRefl = ashfoxPostSafeNormalize(mat3(uInvView) * reflDir);
    if (mat.g > 0.001) {
      float cosTheta = max(dot(-viewDir, viewNorm), 0.0);
      float filmR = clamp(mat.g * ashfoxPostWaterFresnel(cosTheta), 0.0, 1.0);
      float filmT = 1.0 - filmR;
      vec3 prevEnvRef = vec3(0.0);
      if (dn.a > 0.0 && uEnvIntensity > 0.0001) {
        prevEnvRef = ashfoxPostStormEnvRadiance(
          wRefl,
          uEnvHorizon,
          uEnvZenith,
          uEnvStorm,
          uEnvCloudCover,
          uEnvDaylight,
          clamp(mat.r, 0.02, 1.0)
        ) * uEnvIntensity;
      }
      vec3 prevSpec = min(nonEm, max(prevEnvRef, vec3(0.0)) * filmR);
      vec3 baseDiff = max(nonEm - prevSpec, vec3(0.0));
      lit = baseDiff * filmT + max(ssr.rgb, vec3(0.0)) * filmR + emOut;
    } else {
      float specShare = clamp(ssr.a, 0.0, 1.0);
      vec3 envRef = vec3(0.0);
      if (dn.a > 0.0 && uEnvIntensity > 0.0001) {
        envRef = ashfoxPostStormEnvRadiance(
          wRefl,
          uEnvHorizon,
          uEnvZenith,
          uEnvStorm,
          uEnvCloudCover,
          uEnvDaylight,
          clamp(mat.r, 0.02, 1.0)
        ) * uEnvIntensity;
      }
      vec3 prevSpec = min(nonEm, max(envRef, vec3(0.0)) * specShare);
      lit = (nonEm - prevSpec) + max(ssr.rgb, vec3(0.0)) * specShare + emOut;
    }
    if (uEffectWeight < 1.0) lit = mix(unreflected, lit, uEffectWeight);
  }
  lit += max(bloom, vec3(0.0)) * max(uBloomIntensity, 0.0);
  vec3 lin;
  if (uUseAgx != 0) {
    // Roll off only the gain above diffuse white. Keep the original HDR range at
    // unity exposure and scale RGB together before the AgX log ceiling loses hue.
    float peak = max(lit.r, max(lit.g, lit.b));
    float knee = max(1.0, peak);
    float excess = peak * expMul - knee;
    if (excess > 0.0) expMul = (knee + log(1.0 + excess)) / peak;
    vec3 c = ashfoxPostAgxLinear(lit, expMul);
    c = ashfoxFilmGrade(
      c, uGradeSaturation, uGradeShadowFade, uGradeHighlightFade, uGradeContrast
    );
    float vigR2 = dot(vUv * 2.0 - 1.0, vUv * 2.0 - 1.0);
    float vig = 1.0 - clamp(uVignetteStrength, 0.0, 0.5) * smoothstep(0.48, 1.6, vigR2);
    lin = clamp(c * vig, vec3(0.0), vec3(1.0));
  } else {
    lin = clamp(lit * expMul, vec3(0.0), vec3(1.0));
  }
  outColor = vec4(ashfoxPostLinearToSrgb(lin) * scene.a, scene.a);
}
