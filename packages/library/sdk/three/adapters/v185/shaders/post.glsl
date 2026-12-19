// @section postCore
// @ashfox:generated-start post
// Generated from packages/library/sdk/shader-core/post.core.glsl (glsl); do not edit.
// Pure math post-processing kernels shared across Three, Godot, and Unity.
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

float ashfoxPostSsrWeight(
  float roughness,
  float puddleCoverage,
  float reflectMask,
  float cosTheta
) {
  float r = clamp(roughness, 0.0, 1.0);
  float p = clamp(puddleCoverage, 0.0, 1.0);
  float m = clamp(reflectMask, 0.0, 1.0);
  float effRough = mix(r, 0.04, p);
  float gloss = smoothstep(0.58, 0.08, effRough);
  gloss *= gloss;
  float f0 = mix(0.04, 0.02, max(p, m));
  float fresnel = f0 + (1.0 - f0) * pow(clamp(1.0 - cosTheta, 0.0, 1.0), 5.0);
  float surfaceBoost = max(p, m);
  float base = max(gloss * 0.55 * (1.0 - step(0.58, effRough)), surfaceBoost * 0.9);
  return clamp(base * (0.22 + 0.78 * clamp(fresnel * 3.5, 0.0, 1.0)), 0.0, 1.0);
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
  // Canonical AgX Punchy display look: power + saturation preservation without white clip.
  vec3 lin = clamp(pow(c, vec3(2.2)), vec3(0.0), vec3(1.0));
  float luma = ashfoxPostLuma(lin);
  lin = max(mix(vec3(luma), lin, 1.24), vec3(0.0));
  lin = pow(clamp(lin, vec3(0.0), vec3(1.0)), vec3(1.16));
  return clamp(lin, vec3(0.0), vec3(1.0));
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
  lit = mix(lit, max(ssrLinear, vec3(0.0)), clamp(ssrWeight, 0.0, 0.85));
  lit += max(bloomLinear, vec3(0.0)) * max(bloomIntensity, 0.0);
  if (applyAgx != 0) {
    return ashfoxPostAgxLinear(lit, exposureMul);
  }
  return clamp(lit * exposureMul, vec3(0.0), vec3(1.0));
}
// @ashfox:generated-end post

// @section quadVert
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}

// @section gbufferVert
out vec3 vViewPos;
out vec3 vViewNormal;
out vec2 vUv;
out float vWorldUp;

void main() {
  vUv = uv;
  vec4 localPos = vec4(position, 1.0);
  vec3 localNorm = normal;
  #ifdef USE_INSTANCING
    localPos = instanceMatrix * localPos;
    localNorm = mat3(instanceMatrix) * localNorm;
  #endif
  vec4 worldPos = modelMatrix * localPos;
  vec4 viewPos = viewMatrix * worldPos;
  vViewPos = viewPos.xyz;
  vViewNormal = normalize(mat3(viewMatrix) * (mat3(modelMatrix) * localNorm));
  vWorldUp = normalize(mat3(modelMatrix) * localNorm).y;
  gl_Position = projectionMatrix * viewPos;
}

// @section gbufferFrag
uniform float uRoughness;
uniform float uPuddleCoverage;
uniform float uReflectMask;
uniform float uSurfaceWetness;
uniform float uAlphaTest;
uniform float uHasMap;
uniform sampler2D uMap;
uniform float uHasRoughnessMap;
uniform sampler2D uRoughnessMap;
uniform float uHasEmissiveMap;
uniform sampler2D uEmissiveMap;
uniform vec3 uEmissiveColor;
uniform float uEmissiveIntensity;
uniform float uIsTransparent;
uniform float uStaticAo;

in vec3 vViewPos;
in vec3 vViewNormal;
in vec2 vUv;
in float vWorldUp;

layout(location = 0) out vec4 outDepthNormal;
layout(location = 1) out vec4 outMaterial;
layout(location = 2) out vec4 outEmissive;

void main() {
  if (uAlphaTest > 0.0 && uHasMap > 0.5) {
    float a = texture(uMap, vUv).a;
    if (a < uAlphaTest) discard;
  }
  vec3 n = normalize(vViewNormal);
  if (!gl_FrontFacing) n = -n;
  float depthM = max(-vViewPos.z, 0.001);

  float rough = uRoughness;
  float ao = uStaticAo;
  if (uHasRoughnessMap > 0.5) {
    vec4 orm = texture(uRoughnessMap, vUv);
    rough *= orm.g;
  }
  float upMask = uAlphaTest > 0.0 ? 0.0 : smoothstep(0.68, 0.94, vWorldUp);
  float puddle = clamp(uPuddleCoverage * upMask, 0.0, 1.0);
  float wetDrop = clamp(uSurfaceWetness * upMask, 0.0, 1.0);
  if (uAlphaTest > 0.0) {
    rough = max(rough, 0.78);
  } else {
    rough = clamp(mix(rough, 0.06, max(puddle, wetDrop * 0.5)), 0.04, 1.0);
  }
  float reflectMask = uAlphaTest > 0.0 ? 0.0 : clamp(max(uReflectMask, uIsTransparent), 0.0, 1.0);
  if (uIsTransparent > 0.5 && uAlphaTest <= 0.0) {
    rough = min(rough, 0.08);
  }

  vec3 em = uEmissiveColor * uEmissiveIntensity;
  if (uHasEmissiveMap > 0.5) {
    em *= texture(uEmissiveMap, vUv).rgb;
  }
  float emLuma = max(em.r, max(em.g, em.b));
  float emMask = emLuma > 0.001 ? 1.0 : 0.0;

  outDepthNormal = vec4(n, depthM);
  outMaterial = vec4(rough, puddle, reflectMask, ao);
  outEmissive = vec4(em, emMask);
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
  if (mat.b > 0.5 || em.a > 0.5) {
    outColor = vec4(1.0, depthM, 0.0, 1.0);
    return;
  }
  vec3 viewPos = ashfoxPostReconstructViewPos(vUv, depthM, uInvProj);
  vec3 viewNormal = ashfoxPostSafeNormalize(dn.rgb);
  vec3 viewDir = ashfoxPostSafeNormalize(-viewPos);
  float noise = hash12(gl_FragCoord.xy);
  float radiusPx = clamp((uRadiusM / max(depthM, 0.5)) * (0.5 / max(uTexelSize.y, 1e-4)), 2.0, 40.0);

  float occSum = 0.0;
  float weightSum = 0.0;
  float dirs = float(max(uDirections, 1));
  float steps = float(max(uSteps, 1));
  for (int d = 0; d < 8; d++) {
    if (d >= uDirections) break;
    float angle = (float(d) + noise) * (3.14159265 / dirs);
    vec2 dir2 = vec2(cos(angle), sin(angle));
    for (int s = 1; s <= 4; s++) {
      if (s > uSteps) break;
      float frac = (float(s) - 0.35 + noise * 0.25) / steps;
      vec2 offsetUv = dir2 * (radiusPx * frac) * uTexelSize;
      vec2 uvPos = clamp(vUv + offsetUv, vec2(0.0), vec2(1.0));
      vec2 uvNeg = clamp(vUv - offsetUv, vec2(0.0), vec2(1.0));
      vec4 dnPos = texture(uDepthNormalTex, uvPos);
      vec4 dnNeg = texture(uDepthNormalTex, uvNeg);
      if (dnPos.a > 0.0) {
        vec3 delta = ashfoxPostReconstructViewPos(uvPos, dnPos.a, uInvProj) - viewPos;
        float nd = max(dot(viewNormal, ashfoxPostSafeNormalize(delta)), 0.0);
        occSum += ashfoxPostGtaoSliceOccl(viewNormal, delta, uRadiusM, 0.08) * (0.5 + 0.5 * nd);
        weightSum += 1.0;
      }
      if (dnNeg.a > 0.0) {
        vec3 delta = ashfoxPostReconstructViewPos(uvNeg, dnNeg.a, uInvProj) - viewPos;
        float nd = max(dot(viewNormal, ashfoxPostSafeNormalize(delta)), 0.0);
        occSum += ashfoxPostGtaoSliceOccl(viewNormal, delta, uRadiusM, 0.08) * (0.5 + 0.5 * nd);
        weightSum += 1.0;
      }
    }
  }
  float ao = weightSum > 0.0 ? 1.0 - clamp(occSum / weightSum * 1.45, 0.0, 0.92) : 1.0;
  ao = pow(clamp(ao * mat.a, 0.0, 1.0), uPower);
  outColor = vec4(ao, depthM, 0.0, 1.0);
}

// @section gtaoBlurFrag
uniform sampler2D uGtaoTex;
uniform sampler2D uDepthNormalTex;
uniform vec2 uAxis;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec4 centerGtao = texture(uGtaoTex, vUv);
  vec4 centerDn = texture(uDepthNormalTex, vUv);
  if (centerDn.a <= 0.0) {
    outColor = vec4(1.0, 0.0, 0.0, 1.0);
    return;
  }
  float sum = centerGtao.r;
  float total = 1.0;
  float sigmaM = max(0.35, centerDn.a * 0.06);
  for (int i = -2; i <= 2; i++) {
    if (i == 0) continue;
    vec2 tapUv = clamp(vUv + uAxis * uTexelSize * float(i), vec2(0.0), vec2(1.0));
    vec4 tapDn = texture(uDepthNormalTex, tapUv);
    if (tapDn.a <= 0.0) continue;
    float w = ashfoxPostBilateralWeight(centerDn.a, tapDn.a, centerDn.rgb, tapDn.rgb, sigmaM, 8.0);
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
uniform sampler2D uHistoryTex;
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
  if (reflWeight < 0.015) {
    outColor = vec4(0.0);
    return;
  }

  vec3 reflDir = reflect(viewDir, viewNorm);
  vec3 envMiss = ashfoxPostEnvMissRadiance(reflDir, uEnvHorizon, uEnvZenith, rough) * 0.45;
  vec3 currColor = envMiss;
  float hitConf = 0.0;

  if (reflDir.z < 0.95) {
    float stepLen = uMaxDistM / float(max(uSteps, 1));
    float thicknessM = max(0.35, stepLen * 1.45);
    vec3 rayPos = viewPos + viewNorm * max(0.04, depthM * 0.004);
    for (int i = 1; i <= 40; i++) {
      if (i > uSteps) break;
      float t = (float(i) - 0.5) * stepLen * (0.65 + 0.7 * float(i) / float(max(uSteps, 1)));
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
        float fade = ashfoxPostSsrEdgeFade(hitUv, 0.08);
        vec3 hitRgb = texture(uSceneColorTex, hitUv).rgb;
        currColor = mix(envMiss, hitRgb, fade);
        hitConf = fade;
        break;
      }
    }
  }

  vec3 resolved = currColor;
  if (uUseHistory != 0 && uHistoryValid > 0.5) {
    vec4 prev = texture(uHistoryTex, vUv);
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

  outColor = vec4(resolved, reflWeight * (0.18 + 0.82 * hitConf));
}

// @section bloomExtractFrag
uniform sampler2D uEmissiveTex;
uniform float uThreshold;
uniform float uKnee;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec4 em = texture(uEmissiveTex, vUv);
  vec3 bloom = ashfoxPostBloomThreshold(em.rgb * em.a, uThreshold, uKnee);
  outColor = vec4(bloom, 1.0);
}

// @section bloomDownFrag
uniform sampler2D uSourceTex;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 o = uTexelSize;
  vec3 c0 = texture(uSourceTex, vUv).rgb;
  vec3 c1 = texture(uSourceTex, clamp(vUv + vec2(-o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
  vec3 c2 = texture(uSourceTex, clamp(vUv + vec2(o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
  vec3 c3 = texture(uSourceTex, clamp(vUv + vec2(-o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
  vec3 c4 = texture(uSourceTex, clamp(vUv + vec2(o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
  float w0 = ashfoxPostKarisWeight(c0) * 0.4;
  float w1 = ashfoxPostKarisWeight(c1) * 0.15;
  float w2 = ashfoxPostKarisWeight(c2) * 0.15;
  float w3 = ashfoxPostKarisWeight(c3) * 0.15;
  float w4 = ashfoxPostKarisWeight(c4) * 0.15;
  float sumW = max(w0 + w1 + w2 + w3 + w4, 1e-4);
  outColor = vec4((c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3 + c4 * w4) / sumW, 1.0);
}

// @section bloomUpFrag
uniform sampler2D uSourceTex;
uniform sampler2D uBaseTex;
uniform vec2 uTexelSize;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec2 o = uTexelSize * 1.25;
  vec3 s = texture(uSourceTex, vUv).rgb * 4.0;
  s += texture(uSourceTex, clamp(vUv + vec2(-o.x, 0.0), vec2(0.0), vec2(1.0))).rgb * 2.0;
  s += texture(uSourceTex, clamp(vUv + vec2(o.x, 0.0), vec2(0.0), vec2(1.0))).rgb * 2.0;
  s += texture(uSourceTex, clamp(vUv + vec2(0.0, -o.y), vec2(0.0), vec2(1.0))).rgb * 2.0;
  s += texture(uSourceTex, clamp(vUv + vec2(0.0, o.y), vec2(0.0), vec2(1.0))).rgb * 2.0;
  s += texture(uSourceTex, clamp(vUv + vec2(-o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
  s += texture(uSourceTex, clamp(vUv + vec2(o.x, -o.y), vec2(0.0), vec2(1.0))).rgb;
  s += texture(uSourceTex, clamp(vUv + vec2(-o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
  s += texture(uSourceTex, clamp(vUv + vec2(o.x, o.y), vec2(0.0), vec2(1.0))).rgb;
  vec3 base = texture(uBaseTex, vUv).rgb;
  outColor = vec4(base + s * (1.0 / 16.0), 1.0);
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
uniform float uExposureMul;
uniform float uBloomIntensity;
uniform float uIndirectShare;
uniform int uUseGtao;
uniform int uUseSsr;
uniform int uUseBloom;
uniform int uUseAgx;
uniform int uDebugView;

in vec2 vUv;
out vec4 outColor;

void main() {
  vec4 scene = texture(uSceneColorTex, vUv);
  vec4 dn = texture(uDepthNormalTex, vUv);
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

  vec3 lin = ashfoxPostComposite(
    scene.rgb,
    em.rgb * em.a,
    ao,
    ssr.rgb,
    ssr.a,
    bloom,
    uExposureMul,
    uBloomIntensity,
    uIndirectShare,
    uUseAgx
  );
  outColor = vec4(ashfoxPostLinearToSrgb(lin), scene.a);
}
