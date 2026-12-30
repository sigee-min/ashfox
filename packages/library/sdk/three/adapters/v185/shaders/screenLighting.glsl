// Physical depth/normal-aware pixel SSGI and metric contact shadow shaders (GLSL ES 3.00).

// @section screenLightCore
vec3 ashfoxSlSafeNorm(vec3 v) {
  float ls = dot(v, v);
  return ls > 1e-8 ? v * inversesqrt(ls) : vec3(0.0, 0.0, 1.0);
}

float ashfoxSlLuma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

vec3 ashfoxSlReconstructView(vec2 uv, float depthM, mat4 invProj) {
  vec4 clip = vec4(uv * 2.0 - 1.0, 1.0, 1.0);
  vec4 view = invProj * clip;
  vec3 dir = view.xyz / max(abs(view.w), 1e-6);
  return dir * (depthM / max(abs(dir.z), 1e-6));
}

vec2 ashfoxSlProjectUv(vec3 viewPos, mat4 proj) {
  vec4 clip = proj * vec4(viewPos, 1.0);
  if (abs(clip.w) < 1e-5) return vec2(-1.0);
  return (clip.xy / clip.w) * 0.5 + 0.5;
}

float ashfoxSlIgn(vec2 px, float framePhase) {
  return fract(52.9829189 * fract(dot(px + framePhase * vec2(5.588238, 1.6180339), vec2(0.06711056, 0.00583715))));
}

bool ashfoxSlIsExcluded(vec4 mat, vec4 em) {
  // Match water sentinel (reflectMask > 0.5 && staticAo == 0) and emissive cores.
  return (mat.b > 0.5 && mat.a < 0.002) || em.a > 0.5;
}

// Group each phase into eight adjacent columns without splitting derivative
// quads. Swapping x bits 1 and 3 with row parity is its own inverse, so the
// first bilateral pass uses the same mapping to read the trace scratch.
ivec2 ashfoxSlTracePixel(ivec2 p, int width) {
  if ((p.x | 15) < width) {
    int flip = ((p.x >> 1) ^ (p.x >> 3) ^ (p.y >> 1)) & 1;
    p.x ^= flip * 10;
  }
  return p;
}

// @section quadVert
out vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}

// @section screenLightTraceFrag
uniform highp sampler2D uSceneColorTex;
uniform highp sampler2D uDepthNormalTex;
uniform highp sampler2D uMaterialTex;
uniform highp sampler2D uEmissiveTex;
uniform highp sampler2D uVelocityTex;
uniform mat4 uProj;
uniform mat4 uInvProj;
uniform mat4 uInvView;
uniform vec2 uTexelSize;
uniform int uDirections;
uniform int uSteps;
uniform float uRadiusM;
uniform float uContactRadiusM;
uniform float uFramePhase;
uniform vec4 uLightDirView;
// Optional W1-C offscreen voxel GI irradiance (prevents double-counting indirect diffuse).
uniform float uAshfoxGiReady;
uniform float uAshfoxGiRadianceDecode;
uniform highp sampler2D uAshfoxGiPacked;
uniform vec2 uAshfoxGiAtlasSize;
uniform vec4 uAshfoxGiGrid;
uniform vec4 uAshfoxGiOrigin;
uniform mat4 uAshfoxGiInvWorld;
uniform vec4 uAshfoxGiBrickKeys[64];
// Resident 1 m voxel DDA ray uniforms (injected from dda.glsl at program build).
uniform int uAshfoxRayGiRays;
uniform int uAshfoxRayShadowRays;
uniform int uAshfoxAreaLightCount;
uniform vec4 uAshfoxAreaLightPosRadius[8];
uniform vec4 uAshfoxAreaLightColorExt[8];
uniform float toneMappingExposure;
uniform vec3 uAshfoxRaySunColor;

out vec4 outScreenLight;

vec4 ashfoxSlFetchGiCell(float slot, vec3 cell, float stride, float cols) {
  if (cell.x < 0.0 || cell.y < 0.0 || cell.z < 0.0 || cell.x >= stride || cell.y >= stride || cell.z >= stride) {
    return vec4(0.0);
  }
  float sliceW = stride * stride;
  float col = mod(slot, cols);
  float row = floor(slot / cols);
  vec2 tc = vec2(col * sliceW + cell.y * stride + cell.x, row * stride + cell.z);
  if (tc.x < 0.0 || tc.x >= uAshfoxGiAtlasSize.x || tc.y < 0.0 || tc.y >= uAshfoxGiAtlasSize.y) {
    return vec4(0.0);
  }
  vec4 s = texture(uAshfoxGiPacked, (tc + vec2(0.5)) / max(uAshfoxGiAtlasSize, vec2(1.0)));
  return vec4(s.rgb * uAshfoxGiRadianceDecode, s.a);
}

vec4 ashfoxSlSampleVoxelGi(vec3 viewPos, vec3 viewNorm) {
  int count = int(uAshfoxGiOrigin.w + 0.5);
  if (uAshfoxGiReady <= 0.5 || count <= 0) return vec4(0.0);
  vec3 worldPos = (uInvView * vec4(viewPos, 1.0)).xyz;
  vec3 worldNorm = ashfoxSlSafeNorm(mat3(uInvView) * viewNorm);
  float core = max(uAshfoxGiGrid.x, 1.0);
  float halo = max(uAshfoxGiGrid.y, 0.0);
  float stride = core + halo * 2.0;
  float scale = max(uAshfoxGiGrid.z, 1e-4);
  float cols = max(uAshfoxGiGrid.w, 1.0);
  vec3 localPos = (uAshfoxGiInvWorld * vec4(worldPos + worldNorm * (scale * 0.5), 1.0)).xyz;
  vec3 cellF = (localPos - uAshfoxGiOrigin.xyz) / scale;
  vec3 brickF = floor(cellF / core);
  float slot = -1.0;
  for (int i = 0; i < 64; i++) {
    if (i >= count) break;
    vec4 entry = uAshfoxGiBrickKeys[i];
    vec3 d = entry.xyz - brickF;
    if (dot(d, d) < 0.25) {
      slot = entry.w;
      break;
    }
  }
  if (slot < -0.5) return vec4(0.0);
  vec3 c = clamp(floor(cellF - brickF * core) + halo, vec3(0.0), vec3(stride - 1.0));
  vec4 s = ashfoxSlFetchGiCell(slot, c, stride, cols);
  return vec4(max(s.rgb, vec3(0.0)), clamp(s.a, 0.0, 1.0));
}

void main() {
  ivec2 size = textureSize(uDepthNormalTex, 0);
  ivec2 pixel = ashfoxSlTracePixel(ivec2(gl_FragCoord.xy), size.x);
  vec2 samplePos = vec2(pixel) + 0.5;
  vec2 uv = samplePos * uTexelSize;
  vec4 dn = texelFetch(uDepthNormalTex, pixel, 0);
  float depthM = dn.a;
  vec3 viewPos = ashfoxSlReconstructView(uv, depthM, uInvProj);
  vec3 geom = ashfoxSlSafeNorm(cross(dFdx(viewPos), dFdy(viewPos)));
  if (depthM <= 0.0) {
    outScreenLight = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec4 mat = texture(uMaterialTex, uv);
  vec4 em = texture(uEmissiveTex, uv);
  if (ashfoxSlIsExcluded(mat, em)) {
    outScreenLight = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }

  vec3 viewNorm = ashfoxSlSafeNorm(dn.rgb);
  // Alternate 2x2 quads. A skipped pixel must have a traced neighbour in
  // the horizontal filter on the same surface, even when history is rejected.
  if ((((pixel.x ^ pixel.y) >> 1) & 1) != (int(uFramePhase) & 1)) {
    ivec2 peer = pixel + ivec2((pixel.x & 1) == 0 ? -1 : 1, 0);
    if (peer.x >= 0 && peer.x < size.x) {
      vec4 other = texelFetch(uDepthNormalTex, peer, 0);
      if (other.a > 0.0 && abs(depthM - other.a) < max(0.04, depthM * 0.015)
          && dot(viewNorm, ashfoxSlSafeNorm(other.rgb)) > 0.95
          && !ashfoxSlIsExcluded(texelFetch(uMaterialTex, peer, 0), texelFetch(uEmissiveTex, peer, 0))) {
        outScreenLight = vec4(0.0);
        return;
      }
    }
  }
  bool room = ashfoxViewRoomWeight(viewPos, geom) == 1.0;
  vec3 originPos = viewPos + geom * max(0.03, depthM * 0.008);
  float jitterAng = ashfoxSlIgn(samplePos, uFramePhase);
  float jitterDist = ashfoxSlIgn(samplePos + vec2(37.0, 17.0), uFramePhase);
  float pxScale = 0.5 / max(uTexelSize.y, 1e-4);
  float radiusPx = clamp((uRadiusM / max(depthM, 0.5)) * pxScale, 6.0, 96.0);
  float dirs = float(max(uDirections, 1));
  float steps = float(max(uSteps, 1));
  float thicknessM = max(0.45, uRadiusM * 0.48);
  float invR2 = 2.5 / max(uRadiusM * uRadiusM, 1e-4);

  vec3 giAccum = vec3(0.0);
  float giWeight = 0.0;
  float giHits = 0.0;
  float contactOcc = 0.0;

  for (int d = 0; d < 8; d++) {
    if (d >= uDirections) break;
    float angle = (float(d) + jitterAng) * (6.2831853 / dirs);
    vec2 dir2 = vec2(cos(angle), sin(angle));
    bool hitGi = room;
    float bestContact = 0.0;
    for (int s = 1; s <= 6; s++) {
      if (s > uSteps) break;
      float frac = clamp((float(s) - jitterDist) / steps, 0.08, 1.0);
      vec2 sUv = clamp(uv + dir2 * (radiusPx * frac) * uTexelSize, vec2(0.0), vec2(1.0));
      vec4 sDn = texture(uDepthNormalTex, sUv);
      if (sDn.a <= 0.0) continue;
      vec3 sPos = ashfoxSlReconstructView(sUv, sDn.a, uInvProj);
      vec3 delta = sPos - originPos;
      float dist = length(delta);
      if (dist < 0.04 || dist > uRadiusM) continue;
      vec3 rayDir = delta / dist;
      float cosSurf = dot(viewNorm, rayDir);
      if (cosSurf <= 0.14) continue;

      vec3 sNorm = ashfoxSlSafeNorm(sDn.rgb);
      float cosHit = max(dot(sNorm, -rayDir), 0.0);
      float depthDiff = abs(sDn.a - depthM);

      // Metric short-range contact shadow (feet, posts, brick risers, under eaves).
      if (dist < uContactRadiusM && depthDiff < uContactRadiusM * 1.15) {
        float cFall = 1.0 - smoothstep(uContactRadiusM * 0.15, uContactRadiusM, dist);
        bestContact = max(bestContact, clamp((cosSurf - 0.15) * cFall, 0.0, 1.0));
      }

      if (!hitGi && depthDiff < thicknessM && (cosHit > 0.18 || texture(uEmissiveTex, sUv).a > 0.5)) {
        vec3 sCol = max(texture(uSceneColorTex, sUv).rgb, vec3(0.0));
        vec4 sEm = texture(uEmissiveTex, sUv);
        // Scene color already includes emission; take max to prevent double-counting emissive cores.
        vec3 rad = max(sCol, max(sEm.rgb, vec3(0.0)) * sEm.a);
        // True Karis average weight suppresses isolated fireflies without dimming constant radiance.
        float lum = ashfoxSlLuma(rad);
        float karis = 1.0 / (1.0 + lum * 0.25);
        float distFall = 1.0 / (1.0 + dist * dist * invR2);
        float w = cosSurf * mix(0.45, 1.0, cosHit) * distFall * karis;
        giAccum += rad * w;
        giWeight += w;
        giHits += 1.0;
        hitGi = true;
      }
    }
    contactOcc += bestContact;
  }

  // Directional sun/moon contact shadow ray anchors walking actors and ledges to the ground.
  if (uLightDirView.w > 0.001) {
    vec3 lDir = ashfoxSlSafeNorm(uLightDirView.xyz);
    if (dot(viewNorm, lDir) > 0.05) {
      float dirOcc = 0.0;
      float dirLen = min(0.55, uContactRadiusM * 1.35);
      for (int k = 1; k <= 4; k++) {
        float t = dirLen * (float(k) * 0.25);
        vec3 sp = viewPos + lDir * t;
        vec2 suv = ashfoxSlProjectUv(sp, uProj);
        if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) break;
        vec4 sdn = texture(uDepthNormalTex, suv);
        if (sdn.a > 0.0) {
          float diff = (-sp.z) - sdn.a;
          if (diff > 0.015 && diff < dirLen * 0.85) {
            dirOcc = max(dirOcc, (1.0 - smoothstep(0.0, dirLen, t)) * 0.85);
          }
        }
      }
      contactOcc = max(contactOcc, dirOcc * dirs * 0.72);
    }
  }

  // Lambertian normalization (1 / PI) keeps screen-space SSGI in the same radiometric units as DDA.
  vec3 ssgiRad = giWeight > 1e-4 ? (giAccum / giWeight) * 0.31830989 : vec3(0.0);
  float ssgiConf = clamp(giHits / dirs, 0.0, 1.0);
  // Resident 1 m voxel DDA: occluded diffuse color bleeding + finite area emitter soft shadows.
  float areaShadowVis = 1.0;
  float ddaResolvedFrac = 0.0;
  vec3 ddaRad = vec3(0.0);
#ifdef ASHFOX_VOXEL_DDA_AVAILABLE
  if (uAshfoxRayReady > 0.5 && uAshfoxRayMaxSteps > 0) {
    vec3 worldPos = (uInvView * vec4(viewPos, 1.0)).xyz;
    vec3 worldNorm = ashfoxSlSafeNorm(mat3(uInvView) * viewNorm);
    vec3 worldGeom = mat3(uInvView) * geom;
    vec3 sunWorldDir = uLightDirView.w > 0.001
      ? ashfoxSlSafeNorm(mat3(uInvView) * uLightDirView.xyz)
      : vec3(0.0, 1.0, 0.0);
    // 1. Occluded 1 m diffuse color bleeding from nearby colored walls and emitters.
    if (!room && uAshfoxRayGiRays > 0) {
      vec3 upRef = abs(worldNorm.y) < 0.9 ? vec3(0.0, 1.0, 0.0) : vec3(1.0, 0.0, 0.0);
      vec3 tanW = normalize(cross(upRef, worldNorm));
      vec3 bitW = cross(worldNorm, tanW);
      // Ray bricks carry albedo, occupancy and emission but no face sky.
      // Use the committed receiver sample, including for off-screen hits.
      float faceSky = 1.0 + min(0.0, texture(uVelocityTex, uv).a);
      vec3 giRayAccum = vec3(0.0);
      float resolvedRays = 0.0;
      float giReach = min(uAshfoxRayMaxReach, 10.0);
      vec3 rayOriginW = worldPos + worldGeom * max(0.14, depthM * 0.008);
      for (int r = 0; r < 6; r++) {
        if (r >= uAshfoxRayGiRays) break;
        float phi = (float(r) + jitterAng) * (6.2831853 / float(uAshfoxRayGiRays));
        float cosT = sqrt(clamp((float(r) + 0.5) / float(uAshfoxRayGiRays), 0.12, 0.92));
        float sinT = sqrt(max(0.0, 1.0 - cosT * cosT));
        vec3 rDir = normalize(worldNorm * cosT + (tanW * cos(phi) + bitW * sin(phi)) * sinT);
        vec3 hAlb;
        vec3 hEm;
        vec3 hN;
        float hDist;
        int hSt = ashfoxTraceVoxelDda(rayOriginW, rDir, giReach, 0.06, hAlb, hEm, hN, hDist);
        if (hSt == 1) {
          resolvedRays += 1.0;
        } else if (hSt == 2) {
          // A hit inside the receiver's 1 m footprint can be the next cell of the
          // same stair. Keep occlusion and emission, but only gather reflected light
          // as the two cells separate along the receiver normal.
          float separation = smoothstep(0.5, 1.0, hDist * cosT);
          float reachFade = 1.0 - smoothstep(giReach * 0.55, giReach, hDist);
          vec3 rad = hEm;
          if (separation > 0.0 && reachFade > 0.0) {
            vec3 hit = ashfoxShadeVoxelRayHit(hAlb, hEm, hN, rayOriginW + rDir * hDist,
                                               faceSky, sunWorldDir, uAshfoxRaySunColor);
            rad = mix(hEm, hit, separation);
          }
          float att = 1.0 / (1.0 + hDist * hDist * 0.16);
          // Cosine-weighted PDF: misses contribute 0, so normalize by total resolved rays.
          giRayAccum += rad * (att * reachFade);
          resolvedRays += 1.0;
        }
      }
      if (resolvedRays > 0.5) {
        ddaResolvedFrac = resolvedRays / float(uAshfoxRayGiRays);
        ddaRad = toneMappingExposure * giRayAccum / resolvedRays;
      }
    }
    // 2. Finite lantern & window emitter area shadows (top-2 contributing emitters per pixel).
    if (uAshfoxRayShadowRays > 0 && uAshfoxAreaLightCount > 0) {
      int topA = -1;
      int topB = -1;
      float wA = 0.0;
      float wB = 0.0;
      for (int i = 0; i < 8; i++) {
        if (i >= uAshfoxAreaLightCount) break;
        vec4 lp = uAshfoxAreaLightPosRadius[i];
        vec4 lc = uAshfoxAreaLightColorExt[i];
        if (lc.w <= 0.0) continue; // unshadowed fixture_light
        float lDist = distance(worldPos, lp.xyz);
        if (lDist > lp.w) continue;
        float falloff = clamp(1.0 - lDist / max(lp.w, 0.5), 0.0, 1.0);
        float lumW = max(ashfoxSlLuma(lc.rgb), 0.05) * falloff * falloff;
        if (lumW > wA) {
          topB = topA;
          wB = wA;
          topA = i;
          wA = lumW;
        } else if (lumW > wB) {
          topB = i;
          wB = lumW;
        }
      }
      float visSum = 0.0;
      float visW = 0.0;
      if (topA >= 0) {
        vec4 lp = uAshfoxAreaLightPosRadius[topA];
        vec4 lc = uAshfoxAreaLightColorExt[topA];
        visSum += ashfoxTraceAreaShadowDda(worldPos, worldGeom, lp.xyz, lc.w, uAshfoxRayShadowRays, uFramePhase + float(topA) * 3.1) * wA;
        visW += wA;
      }
      if (topB >= 0) {
        vec4 lp = uAshfoxAreaLightPosRadius[topB];
        vec4 lc = uAshfoxAreaLightColorExt[topB];
        visSum += ashfoxTraceAreaShadowDda(worldPos, worldGeom, lp.xyz, lc.w, max(2, uAshfoxRayShadowRays / 2), uFramePhase + float(topB) * 3.1) * wB;
        visW += wB;
      }
      if (visW > 1e-4) {
        areaShadowVis = visSum / visW;
      }
    }
  }
#endif
  // Single normalized partition across R3 DDA, confidence-weighted W2-C SSGI, and W1 residual.
  // Identical constant-radiance inputs remain strictly invariant as coverage shifts between estimators.
  vec4 w1Sample = !room && uAshfoxGiReady > 0.5 ? ashfoxSlSampleVoxelGi(viewPos, geom) : vec4(0.0);
  vec3 w1Rad = w1Sample.rgb * (toneMappingExposure * 0.31830989);
  // A resident voxel hit knows the surface but not its forward lamp lighting.
  // Give visible hits their measured radiance and trace the missing coverage.
  float wSsgi = ssgiConf;
  float wDda = (1.0 - wSsgi) * ddaResolvedFrac;
  float wW1 = (1.0 - wSsgi - wDda) * w1Sample.a;
  float wTotal = wDda + wSsgi + wW1;
  vec3 indirectIrr = wTotal > 1e-4 ? (ddaRad * wDda + ssgiRad * wSsgi + w1Rad * wW1) / wTotal : vec3(0.0);
  vec3 ssgi = indirectIrr * em.rgb;

  float contactVis = (1.0 - clamp((contactOcc / dirs) * 1.15, 0.0, 0.75)) * mix(0.28, 1.0, areaShadowVis);
  outScreenLight = vec4(max(ssgi, vec3(0.0)), clamp(contactVis, 0.2, 1.0));
}

// @section screenLightBlurFrag
uniform highp sampler2D uSourceTex;
uniform highp sampler2D uDepthNormalTex;
uniform highp sampler2D uMaterialTex;
uniform highp sampler2D uEmissiveTex;
uniform vec2 uAxis;

in vec2 vUv;
out vec4 outScreenLight;

void main() {
  vec4 cDn = texture(uDepthNormalTex, vUv);
  if (cDn.a <= 0.0 || ashfoxSlIsExcluded(texture(uMaterialTex, vUv), texture(uEmissiveTex, vUv))) {
    outScreenLight = vec4(0.0, 0.0, 0.0, 1.0);
    return;
  }
  vec3 cNorm = ashfoxSlSafeNorm(cDn.rgb);
  float sigmaM = max(0.08, cDn.a * 0.045);
  ivec2 size = textureSize(uSourceTex, 0);
  vec4 acc = vec4(0.0);
  float wSum = 0.0;
  for (int i = -3; i <= 3; i++) {
    ivec2 p = clamp(ivec2(gl_FragCoord.xy) + ivec2(uAxis) * i, ivec2(0), size - 1);
    ivec2 source = uAxis.x > 0.0 ? ashfoxSlTracePixel(p, size.x) : p;
    vec4 tap = texelFetch(uSourceTex, source, 0);
    // Valid contact visibility is at least 0.2. Zero marks an untraced tap.
    if (tap.a == 0.0) continue;
    vec4 tDn = texelFetch(uDepthNormalTex, p, 0);
    if (tDn.a <= 0.0) continue;
    if (ashfoxSlIsExcluded(texelFetch(uMaterialTex, p, 0), texelFetch(uEmissiveTex, p, 0))) continue;
    float wd = exp(-abs(cDn.a - tDn.a) / sigmaM);
    float wn = pow(clamp(dot(cNorm, ashfoxSlSafeNorm(tDn.rgb)), 0.0, 1.0), 16.0);
    int ai = abs(i);
    float ws = ai == 0 ? 1.0 : (ai == 1 ? 0.85 : (ai == 2 ? 0.55 : 0.28));
    float w = wd * wn * ws;
    acc += tap * w;
    wSum += w;
  }
  outScreenLight = acc / max(wSum, 1e-4);
}

// @section screenLightTemporalFrag
uniform highp sampler2D uCurrTex;
uniform highp sampler2D uHistoryTex;
uniform highp sampler2D uDepthNormalTex;
uniform highp sampler2D uPrevDepthNormalTex;
uniform highp sampler2D uVelocityTex;
uniform vec2 uTexelSize;
uniform float uHistoryValid;
uniform float uHistoryRatio;
uniform float uHistoryAlpha;

in vec2 vUv;
out vec4 outScreenLight;

void main() {
  vec4 curr = texture(uCurrTex, vUv);
  vec4 currDn = texture(uDepthNormalTex, vUv);
  if (uHistoryValid < 0.5 || currDn.a <= 0.0) {
    outScreenLight = curr;
    return;
  }
  vec4 vel = texture(uVelocityTex, vUv);
  // Reject SSGI/contact history whenever motion resolve flagged disocclusion, identity change, or spawn.
  if (vel.b >= 0.95) {
    outScreenLight = curr;
    return;
  }
  vec2 prevUv = vUv + vel.xy;
  if (prevUv.x < 0.0 || prevUv.x > 1.0 || prevUv.y < 0.0 || prevUv.y > 1.0) {
    outScreenLight = curr;
    return;
  }
  vec4 prevDn = texture(uPrevDepthNormalTex, prevUv);
  if (prevDn.a <= 0.0) {
    outScreenLight = curr;
    return;
  }
  float relDepth = abs(prevDn.a - currDn.a) / max(currDn.a, 0.25);
  float nd = dot(ashfoxSlSafeNorm(currDn.rgb), ashfoxSlSafeNorm(prevDn.rgb));
  if (relDepth > 0.06 || nd < 0.75) {
    outScreenLight = curr;
    return;
  }

  // Clamp history to local 3x3 cross neighborhood to eliminate moving-light trails.
  vec4 minV = curr;
  vec4 maxV = curr;
  vec2 ox = vec2(uTexelSize.x, 0.0);
  vec2 oy = vec2(0.0, uTexelSize.y);
  vec4 n0 = texture(uCurrTex, clamp(vUv + ox, vec2(0.0), vec2(1.0)));
  vec4 n1 = texture(uCurrTex, clamp(vUv - ox, vec2(0.0), vec2(1.0)));
  vec4 n2 = texture(uCurrTex, clamp(vUv + oy, vec2(0.0), vec2(1.0)));
  vec4 n3 = texture(uCurrTex, clamp(vUv - oy, vec2(0.0), vec2(1.0)));
  minV = min(minV, min(min(n0, n1), min(n2, n3)));
  maxV = max(maxV, max(max(n0, n1), max(n2, n3)));
  vec4 hist = texture(uHistoryTex, prevUv);
  hist.rgb *= uHistoryRatio;
  hist = clamp(hist, minV, maxV);
  float alpha = clamp(max(uHistoryAlpha, vel.b * 0.5), 0.08, 1.0);
  outScreenLight = mix(hist, curr, alpha);
}

// @section screenLightApplyFrag
uniform mat4 uInvProj;
uniform highp sampler2D uSceneColorTex;
uniform highp sampler2D uScreenLightTex;
uniform highp sampler2D uDepthNormalTex;
uniform highp sampler2D uMaterialTex;
uniform highp sampler2D uEmissiveTex;
uniform highp sampler2D uGtaoTex;
uniform vec2 uSsrTexelSize;
uniform float uSsgiIntensity;
uniform float uContactStrength;
uniform int uUseGtao;

in vec2 vUv;
out vec4 outSceneLit;

void main() {
  vec4 scene = texture(uSceneColorTex, vUv);
  vec4 dn = texture(uDepthNormalTex, vUv);
  vec4 mat = texture(uMaterialTex, vUv);
  vec4 em = texture(uEmissiveTex, vUv);
  if (dn.a <= 0.0 || ashfoxSlIsExcluded(mat, em)) {
    outSceneLit = scene;
    return;
  }

  // Depth/normal-guided 2x2 bilateral upsample from ssrScale screen lighting buffer.
  vec2 baseUv = floor(vUv / uSsrTexelSize) * uSsrTexelSize + uSsrTexelSize * 0.5;
  vec3 cNorm = ashfoxSlSafeNorm(dn.rgb);
  float sigmaM = max(0.08, dn.a * 0.04);
  vec4 slAcc = vec4(0.0);
  float wSum = 0.0;
  for (int y = 0; y <= 1; y++) {
    for (int x = 0; x <= 1; x++) {
      vec2 suv = clamp(baseUv + (vec2(float(x), float(y)) - 0.5) * uSsrTexelSize, vec2(0.0), vec2(1.0));
      vec4 tDn = texture(uDepthNormalTex, suv);
      if (tDn.a <= 0.0) continue;
      if (ashfoxSlIsExcluded(texture(uMaterialTex, suv), texture(uEmissiveTex, suv))) continue;
      float w = exp(-abs(dn.a - tDn.a) / sigmaM) * pow(clamp(dot(cNorm, ashfoxSlSafeNorm(tDn.rgb)), 0.0, 1.0), 8.0);
      w = max(w, 1e-4);
      slAcc += texture(uScreenLightTex, suv) * w;
      wSum += w;
    }
  }
  vec4 sl = wSum > 1e-3 ? slAcc / wSum : texture(uScreenLightTex, vUv);
  vec3 base = scene.a > 1e-5 ? max(scene.rgb / scene.a, vec3(0.0)) : vec3(0.0);

  // Apply macro GTAO and short-range contact occlusion once to indirect energy (composite skips duplicate AO).
  float macroAo = uUseGtao != 0 ? clamp(texture(uGtaoTex, vUv).r, 0.05, 1.0) : 1.0;
  float contactVis = clamp(sl.a, 0.2, 1.0);
  float contactAo = mix(1.0, contactVis, clamp(uContactStrength, 0.0, 1.0));
  float combinedAo = min(macroAo, contactAo);
  // Suppress diffuse bounce on smooth/metallic/puddle films (SSR handles specular).
  float rough = clamp(mat.r, 0.04, 1.0);
  float specMask = clamp(max(mat.g, mat.b), 0.0, 1.0);
  float diffuseMask = smoothstep(0.08, 0.55, rough) * (1.0 - specMask);
  // The room material already integrated diffuse flux with its own albedo.
  // Reject outdoor GI after upsampling too, including history across an opening.
  sl.rgb *= 1.0 - ashfoxViewRoomWeight(ashfoxSlReconstructView(vUv, dn.a, uInvProj), cNorm);
  vec3 lit = base + max(sl.rgb, vec3(0.0)) * (uSsgiIntensity * diffuseMask * combinedAo);
  outSceneLit = vec4(lit * scene.a, scene.a);
}
