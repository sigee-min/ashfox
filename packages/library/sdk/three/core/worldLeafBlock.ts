/**
 * Voxel-leaf-only shading chunks for `world_leaf_block` (Three.js).
 * Kept strictly separate from ground-card `worldFlora.glsl` / `flora.core.glsl`.
 * Displacement is a continuous function of world position weighted by `uv1.y` so
 * shared corners across adjacent voxel leaf faces move coherently without cracking.
 */

export const LEAF_BLOCK_VERT_PARS = /* glsl */ `
#ifndef USE_UV1
attribute vec2 uv1;
#endif
uniform float uLeafTime;
uniform float uLeafAmp;
uniform float uLeafFreq;
vec3 ashfoxLeafBlockDisp(vec3 wp, float swayW, float time, float amp, float freq) {
  if (swayW <= 0.0 || amp <= 0.0) return vec3(0.0);
  float t = time * freq;
  float p1 = dot(wp.xz, vec2(0.29, 0.21)) + wp.y * 0.14;
  float p2 = dot(wp.xz, vec2(-0.17, 0.26)) + wp.y * 0.09;
  float gust = sin(t + p1) * (0.68 + 0.32 * sin(t * 0.43 + p2));
  float flutter = 0.22 * sin(t * 1.85 + dot(wp, vec3(0.71, 0.53, -0.61)));
  float w = clamp(swayW, 0.0, 0.75) * amp;
  return vec3((0.82 * gust + -0.57 * flutter) * w, 0.12 * flutter * w, (0.57 * gust + 0.82 * flutter) * w);
}
`;

export const LEAF_BLOCK_VERT_BODY = /* glsl */ `
#include <begin_vertex>
if (uv1.y > 0.0) {
  #ifdef USE_INSTANCING
    mat4 leafM = modelMatrix * instanceMatrix;
  #else
    mat4 leafM = modelMatrix;
  #endif
  vec3 leafWp = (leafM * vec4(transformed, 1.0)).xyz;
  vec3 leafDisp = ashfoxLeafBlockDisp(leafWp, uv1.y, uLeafTime, uLeafAmp, uLeafFreq);
  transformed += vec3(
    dot(leafDisp, leafM[0].xyz) / max(1e-8, dot(leafM[0].xyz, leafM[0].xyz)),
    dot(leafDisp, leafM[1].xyz) / max(1e-8, dot(leafM[1].xyz, leafM[1].xyz)),
    dot(leafDisp, leafM[2].xyz) / max(1e-8, dot(leafM[2].xyz, leafM[2].xyz))
  );
}
`;

export const LEAF_BLOCK_SSS_FRAG_PARS = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uLeafSunColor;
uniform float uLeafSssStrength;
uniform float uLeafSssPower;
`;

export const LEAF_BLOCK_SSS_FRAG_BODY = /* glsl */ `
#include <lights_fragment_end>
vec3 ashfoxLeafSunV = normalize((viewMatrix * vec4(uSunDir, 0.0)).xyz);
float ashfoxLeafBackFace = gl_FrontFacing ? 1.0 : 0.86;
reflectedLight.directDiffuse *= ashfoxLeafBackFace;
reflectedLight.indirectDiffuse *= ashfoxLeafBackFace;
vec3 ashfoxLeafHalf = normalize(ashfoxLeafSunV + geometryNormal * 0.42);
float ashfoxLeafBackDot = pow(clamp(dot(geometryViewDir, -ashfoxLeafHalf), 0.0, 1.0), uLeafSssPower);
float ashfoxLeafWrap = clamp(0.45 - 0.55 * dot(geometryNormal, ashfoxLeafSunV), 0.0, 1.0);
float ashfoxLeafDay = clamp(uSunDir.y * 1.5 + 0.2, 0.0, 1.0);
reflectedLight.directDiffuse += diffuseColor.rgb * uLeafSunColor * (ashfoxLeafBackDot * 0.78 + 0.18 * ashfoxLeafWrap) * uLeafSssStrength * ashfoxLeafDay;
`;
