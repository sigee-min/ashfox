/**
 * Voxel-leaf-only shading chunks for `world_leaf_block` (Three.js).
 * Kept strictly separate from ground-card `worldFlora.glsl` / `flora.core.glsl`.
 * Displacement matches canonical `canopyFoliage.core.glsl` across main, depth, velocity
 * and shadow draws so shared corners and alpha-tested silhouettes stay coherent without cracking.
 * Shading adds thickness-attenuated warm backlit transmission and layered interior parallax.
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
  return vec3((0.82 * gust - 0.57 * flutter) * w, 0.12 * flutter * w, (0.57 * gust + 0.82 * flutter) * w);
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
float ashfoxLeafBackFace = gl_FrontFacing ? 1.0 : 0.88;
// Approximate interior canopy thickness from baked AO/sky shade (thin outer leaves transmit vividly).
#ifdef USE_COLOR
  float ashfoxLeafOcc = clamp(dot(vColor.rgb, vec3(0.3333333)), 0.0, 1.0);
#else
  float ashfoxLeafOcc = 0.85;
#endif
float ashfoxLeafThickness = (1.0 - ashfoxLeafOcc) * 1.6;
float ashfoxLeafAtten = exp(-ashfoxLeafThickness * 1.85);
// Layered interior parallax and deep interior occlusion for volumetric crown contrast.
float ashfoxLeafNdotV = clamp(abs(dot(geometryNormal, geometryViewDir)), 0.0, 1.0);
float ashfoxLeafParallax = mix(0.84, 1.08, ashfoxLeafNdotV) * (0.86 + 0.14 * ashfoxLeafOcc);
reflectedLight.directDiffuse *= ashfoxLeafBackFace * ashfoxLeafParallax;
reflectedLight.indirectDiffuse *= ashfoxLeafBackFace * mix(0.58, 1.0, ashfoxLeafOcc);
vec3 ashfoxLeafHalf = normalize(ashfoxLeafSunV + geometryNormal * 0.38);
float ashfoxLeafBackDot = pow(clamp(dot(geometryViewDir, -ashfoxLeafHalf), 0.0, 1.0), uLeafSssPower);
float ashfoxLeafWrap = clamp(0.48 - 0.52 * dot(geometryNormal, ashfoxLeafSunV), 0.0, 1.0);
float ashfoxLeafDay = clamp(uSunDir.y * 1.5 + 0.2, 0.0, 1.0);
float ashfoxLeafEdge = smoothstep(0.28, 0.88, ashfoxLeafOcc);
vec3 ashfoxLeafWarmTint = mix(vec3(1.12, 1.24, 0.38), vec3(1.42, 1.26, 0.44), ashfoxLeafBackDot);
reflectedLight.directDiffuse += diffuseColor.rgb * uLeafSunColor * ashfoxLeafWarmTint * (ashfoxLeafBackDot * 1.85 + 0.36 * ashfoxLeafWrap) * uLeafSssStrength * ashfoxLeafDay * ashfoxLeafAtten * (0.45 + 0.75 * ashfoxLeafEdge);
`;
