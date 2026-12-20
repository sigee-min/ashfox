// @section atlas_pars
flat varying vec4 vAshfoxBounds;
uniform float uAshfoxAtlasDepth;
uniform float uAshfoxSunElevation;
uniform float uAshfoxPomFadeStart;
uniform float uAshfoxPomFadeEnd;

vec4 ashfoxAtlasBounds(vec2 uv, vec4 face) {
  return face + floor(uv).xyxy;
}

float ashfoxAtlasEdgeFade(vec2 uv, vec4 bounds, vec2 size) {
  vec2 edge = min(uv - bounds.xy, bounds.zw - uv) * size;
  return smoothstep(1.0, 2.0, min(edge.x, edge.y));
}

// @section atlas_setup
#include <logdepthbuf_fragment>
vec2 ashfoxUv = vRoughnessMapUv;
vec2 ashfoxDx = dFdx(ashfoxUv);
vec2 ashfoxDy = dFdy(ashfoxUv);
vec2 ashfoxSize = vec2(textureSize(roughnessMap, 0));
vec4 ashfoxFace = ashfoxAtlasBounds(ashfoxUv, vAshfoxBounds);
float ashfoxFade = ashfoxAtlasEdgeFade(ashfoxUv, ashfoxFace, ashfoxSize);
ashfoxSunTransmission = 1.0;
// Dual basis converts view-space metres to atlas UV, including mirrored and rotated faces.
vec3 ashfoxX = -dFdx(vViewPosition);
vec3 ashfoxY = -dFdy(vViewPosition);
float distanceM = length(vViewPosition);
ashfoxFade *= 1.0 - smoothstep(uAshfoxPomFadeStart, uAshfoxPomFadeEnd, distanceM);
vec3 ashfoxN = normalize(vNormal);
float ashfoxDepth = ashfoxPomDepth(uAshfoxAtlasDepth, dot(vViewPosition, ashfoxN) / distanceM) * ashfoxFade;
// Keep the derivative-based area guard out of zero-depth lighting on Metal.
if (ashfoxDepth > 0.0) {
  float area = dot(cross(ashfoxX, ashfoxY), ashfoxN);
  float invArea = abs(area) > 1e-12 ? 1.0 / area : 0.0;
  vec3 ashfoxV = vViewPosition / distanceM;
  mat3 frame = mat3(cross(ashfoxY, ashfoxN) * invArea, cross(ashfoxN, ashfoxX) * invArea, ashfoxN);
  mat2 uvBasis = mat2(ashfoxDx, ashfoxDy);
  vec3 viewRay = ashfoxV * frame;
  viewRay.xy = uvBasis * viewRay.xy;
  vec2 inset = 0.5 / ashfoxSize;
  vec4 bounds = ashfoxFace + vec4(inset, -inset);
  vec3 hit = ashfoxTerrainPomUv(ashfoxUv, ashfoxDx, ashfoxDy, viewRay, 0.0, ashfoxDepth, false, bounds);
  #if ASHFOX_POM_SHADOW_STEPS > 0 && NUM_DIR_LIGHTS > 0
    vec3 sunRay = directionalLights[0].direction * frame;
    sunRay.xy = uvBasis * sunRay.xy;
    ashfoxSunTransmission = ashfoxPomSun(hit, ashfoxUv, sunRay, 0.0, ashfoxDepth, ashfoxFade, bounds);
  #endif
  ashfoxUv = hit.xy;
}
#ifdef USE_AOMAP
ashfoxDirectAo = mix(1.0, texture2D(aoMap, ashfoxUv).r, ashfoxFade);
#endif
#define vMapUv ashfoxUv
#define vNormalMapUv ashfoxUv
#define vMetalnessMapUv ashfoxUv
#define vRoughnessMapUv ashfoxUv
#define vAoMapUv ashfoxUv
#define vEmissiveMapUv ashfoxUv

// @section atlas_surface
uniform float uAshfoxAtlasDepth;
flat varying vec4 vAshfoxBounds;
uniform vec4 uAshfoxRects[ASHFOX_ATLAS_COUNT];
vec2 ashfoxAtlasUv(vec2 uv, float layer) {
  if (layer < 0.0) return uv;
  vec4 rect = uAshfoxRects[int(layer)];
  return rect.xy + fract(uv) * rect.zw;
}
vec4 ashfoxAtlasSample(sampler2D tex, vec2 uv, float layer, vec2 dx, vec2 dy) {
  if (layer < 0.0) return textureGrad(tex, uv, dx, dy);
  vec4 rect = uAshfoxRects[int(layer)];
  vec2 scale = rect.zw;
  vec2 tilePx = max(vec2(textureSize(tex, 0)) * scale, vec2(1.0));
  vec2 mipFoot = max(vec2(1.0), vec2(length(vec2(dx.x, dy.x)), length(vec2(dx.y, dy.y))) * tilePx);
  vec2 inset = clamp(0.5 * mipFoot / tilePx, vec2(0.0), vec2(0.45));
  vec2 safeUv = rect.xy + clamp(fract(uv), inset, vec2(1.0) - inset) * scale;
  return textureGrad(tex, safeUv, dx * scale, dy * scale);
}
// @section pom_shared
#ifdef ASHFOX_ATLAS_COUNT
float ashfoxTerrainHeight(vec2 uv, float layer, vec2 dx, vec2 dy, bool varied) {
  return 1.0 - ashfoxAtlasSample(roughnessMap, uv, layer, dx, dy).a;
}
float ashfoxPomFetch(vec2 uv, float layer) {
  ivec2 size = textureSize(roughnessMap, 0);
  if (layer < 0.0) {
    ivec2 raw = clamp(ivec2(uv * vec2(size)), ivec2(0), size - ivec2(1));
    return texelFetch(roughnessMap, raw, 0).a;
  }
  vec4 rect = uAshfoxRects[int(layer)];
  vec2 sizeF = vec2(size);
  ivec2 lo = clamp(ivec2(rect.xy * sizeF), ivec2(0), size - ivec2(1));
  ivec2 hi = clamp(ivec2((rect.xy + rect.zw) * sizeF) - ivec2(1), lo, size - ivec2(1));
  ivec2 coord = clamp(ivec2(ashfoxAtlasUv(uv, layer) * sizeF), lo, hi);
  return texelFetch(roughnessMap, coord, 0).a;
}
#elif defined(ASHFOX_ATLAS_POM)
float ashfoxTerrainHeight(vec2 uv, float layer, vec2 gradX, vec2 gradY, bool varied) {
  return 1.0 - textureGrad(roughnessMap, uv, gradX, gradY).a;
}
float ashfoxPomFetch(vec2 uv, float layer) {
  ivec2 size = textureSize(roughnessMap, 0);
  ivec2 coord = clamp(ivec2(uv * vec2(size)), ivec2(0), size - ivec2(1));
  return texelFetch(roughnessMap, coord, 0).a;
}
#else
float ashfoxPomFetch(vec2 uv, float layer) {
  ivec2 size = textureSize(uAshfoxTerrainOrmhArr, 0).xy;
  ivec2 coord = clamp(ivec2(uv * vec2(size)), ivec2(0), size - ivec2(1));
  return texelFetch(uAshfoxTerrainOrmhArr, ivec3(coord, int(layer)), 0).a;
}

// Mask-zero layers keep the baseline level-zero march and implicit texture filtering.
float ashfoxTerrainHeight(vec2 uv, float layer, vec2 gradX, vec2 gradY, bool varied) {
  return 1.0 - (varied
    ? textureGrad(uAshfoxTerrainOrmhArr, vec3(uv, layer), gradX, gradY).a
    : textureLod(uAshfoxTerrainOrmhArr, vec3(uv, layer), 0.0).a);
}

#endif
#if ASHFOX_POM_STEPS > 0
vec4 ashfoxTileBounds(vec2 uv) {
  vec2 lo = floor(uv);
  return vec4(lo, lo + 1.0 - 0.0001);
}

// xy is the hit UV, z the depth below the top of the layer.
vec3 ashfoxTerrainPomUv(vec2 baseUv, vec2 gradX, vec2 gradY, vec3 tView, float layer, float depth, bool varied, vec4 bounds) {
  vec2 travel = -tView.xy * (depth / max(tView.z, 0.12));
  vec2 tile = floor(baseUv);
  vec2 local = baseUv - tile;
  vec4 localBounds = bounds - tile.xyxy;
  float stride = 1.0 / float(ASHFOX_POM_STEPS);
  vec2 advance = travel * stride;
  float hi = 1.0;
  float above = 1.0;
  float below = 0.0;
  for (int i = 1; i <= ASHFOX_POM_STEPS; ++i) {
    vec2 uv = ashfoxPomClamp(local, advance * float(i), depth, localBounds);
    float h = ashfoxPomFetch(uv, layer);
    hi = float(i) * stride;
    below = hi - (1.0 - h);
    if (below >= 0.0) break;
    above = -below;
  }
  if (hi == stride) above = max(0.0, stride - below);
  stride *= 0.5;
  vec2 midUv = ashfoxPomClamp(baseUv, travel * (hi - stride), depth, bounds);
  float mid = hi - stride - ashfoxTerrainHeight(midUv, layer, gradX, gradY, varied);
  if (mid >= 0.0) {
    hi -= stride;
    below = mid;
  } else {
    above = -mid;
  }
  float hit = max(0.0, hi - stride * below / max(above + below, 0.00001));
  return vec3(ashfoxPomClamp(baseUv, travel * hit, depth, bounds), hit);
}

#if ASHFOX_POM_SHADOW_STEPS > 0
// Directional height visibility toward the light without a flat 0.40 shadow floor.
float ashfoxPomDirectionalVis(float obstruction, float fade, float nDotL) {
  if (nDotL <= 0.0 || fade <= 0.0) return 1.0;
  float occ = smoothstep(0.0, 0.44, clamp(obstruction, 0.0, 1.0));
  float trans = mix(1.0, 0.08, occ);
  float angleFade = smoothstep(0.0, 0.06, nDotL);
  return mix(1.0, trans, clamp(fade * angleFade, 0.0, 1.0));
}

float ashfoxPomSun(vec3 hit, vec2 origin, vec3 light, float layer, float depth, float fade, vec4 bounds) {
  if (light.z <= 0.0 || uAshfoxSunElevation <= 0.0) return 1.0;
  if (hit.z <= 0.001) return 1.0;
  float lightZ = max(light.z, 0.06);
  float startH = 1.0 - hit.z;
  float rayLen = hit.z / lightZ;
  int steps = min(ASHFOX_POM_SHADOW_STEPS * 2, 16);
  float invSteps = 1.0 / float(steps);
  float rise = hit.z * invSteps;
  vec2 tile = floor(origin);
  vec2 hitLocal = hit.xy - tile;
  vec4 localBounds = bounds - tile.xyxy;
  vec2 stepUv = light.xy * (rayLen * invSteps * max(depth * 2.2, 0.01));
  float obstruction = 0.0;
  for (int i = 1; i <= 16; ++i) {
    if (i > steps) break;
    float f = float(i);
#if defined(ASHFOX_ATLAS_COUNT) || defined(ASHFOX_ATLAS_POM)
    vec2 uv = clamp(hitLocal + stepUv * f, localBounds.xy, localBounds.zw);
#else
    vec2 uv = fract(hitLocal + stepUv * f);
#endif
    float sampled = ashfoxPomFetch(uv, layer);
    float ray = startH + f * rise + 0.008;
    float diff = sampled - ray;
    if (diff > 0.0) {
      float prox = 1.0 - 0.35 * (f * invSteps);
      obstruction = max(obstruction, diff * 6.5 * prox);
    }
  }
  return ashfoxPomDirectionalVis(obstruction, fade, light.z);
}
#endif
#endif
