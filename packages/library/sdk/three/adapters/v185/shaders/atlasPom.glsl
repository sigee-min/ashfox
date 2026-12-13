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
float ashfoxSunTransmission = 1.0;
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
#define vMapUv ashfoxUv
#define vNormalMapUv ashfoxUv
#define vMetalnessMapUv ashfoxUv
#define vRoughnessMapUv ashfoxUv
#define vAoMapUv ashfoxUv
#define vEmissiveMapUv ashfoxUv
