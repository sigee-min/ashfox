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
uniform vec2 uLeafGrid;
uniform vec4 uLeafTransmission[64];
uniform float uLeafSssStrength;
uniform float uLeafSssPower;
`;

export const LEAF_BLOCK_SSS_FRAG_BODY = /* glsl */ `
#include <lights_fragment_end>
vec3 ashfoxLeafSunRaw = (viewMatrix * vec4(uSunDir, 0.0)).xyz;
vec3 ashfoxLeafSunV = ashfoxLeafSunRaw / max(length(ashfoxLeafSunRaw), 1e-5);
float ashfoxLeafBackFace = gl_FrontFacing ? 1.0 : 0.86;
float ashfoxLeafTrans = uLeafSssStrength;
#ifdef USE_MAP
if (uLeafGrid.x > 0.0 && uLeafGrid.y > 0.0) {
  vec2 ashfoxCell = clamp(floor(vMapUv * uLeafGrid), vec2(0.0), max(uLeafGrid - vec2(1.0), vec2(0.0)));
  int ashfoxSlot = clamp(int(ashfoxCell.y * uLeafGrid.x + ashfoxCell.x), 0, 255);
  ashfoxLeafTrans = uLeafTransmission[ashfoxSlot / 4][ashfoxSlot % 4];
}
#endif
ashfoxLeafTrans = clamp(ashfoxLeafTrans, 0.0, 1.0);
// Recover perceptual canopy visibility from linear-encoded baked AO/sky vertex colors.
#ifdef USE_COLOR
  float ashfoxLeafRawOcc = max(dot(vColor.rgb, vec3(0.3333333)), 0.0);
  float ashfoxLeafOcc = clamp(pow(max(ashfoxLeafRawOcc, 1e-6), 0.45454545), 0.0, 1.0);
#else
  float ashfoxLeafOcc = 0.85;
#endif
float ashfoxLeafDepth = 1.0 - ashfoxLeafOcc;
float ashfoxLeafThickness = ashfoxLeafDepth * 1.35;
float ashfoxLeafAtten = exp(-ashfoxLeafThickness * 1.45);
// Energy-conserving parallax and deep cool-green interior occlusion for volumetric crown contrast.
float ashfoxLeafNdotV = clamp(abs(dot(geometryNormal, geometryViewDir)), 0.0, 1.0);
float ashfoxLeafParallax = mix(0.82, 1.0, ashfoxLeafNdotV) * (0.84 + 0.16 * ashfoxLeafOcc);
vec3 ashfoxCoolShadow = mix(vec3(1.0), vec3(0.42, 0.64, 0.72), ashfoxLeafDepth * 0.62);
// Redistribute a transmittance share from direct reflection into backlit transmission.
reflectedLight.directDiffuse *= ashfoxLeafBackFace * ashfoxLeafParallax * (1.0 - ashfoxLeafTrans * 0.28);
reflectedLight.indirectDiffuse *= ashfoxLeafBackFace * mix(0.24, 0.92, ashfoxLeafOcc * ashfoxLeafOcc) * ashfoxCoolShadow;
// Suppress chalky grazing sky-specular washout on matte leaf cards.
reflectedLight.directSpecular *= mix(0.05, 0.22, ashfoxLeafOcc);
reflectedLight.indirectSpecular *= mix(0.04, 0.16, ashfoxLeafOcc);
vec3 ashfoxLeafHalfRaw = ashfoxLeafSunV + geometryNormal * 0.35;
vec3 ashfoxLeafHalf = ashfoxLeafHalfRaw / max(length(ashfoxLeafHalfRaw), 1e-5);
float ashfoxLeafBackDot = pow(clamp(dot(geometryViewDir, -ashfoxLeafHalf), 0.0, 1.0), uLeafSssPower);
float ashfoxLeafWrap = clamp(0.42 - 0.58 * dot(geometryNormal, ashfoxLeafSunV), 0.0, 1.0);
float ashfoxLeafDay = smoothstep(-0.08, 0.30, uSunDir.y);
float ashfoxLeafEdge = smoothstep(0.26, 0.80, ashfoxLeafOcc);
vec3 ashfoxLeafWarmTint = mix(vec3(0.96, 1.38, 0.30), vec3(1.22, 1.52, 0.32), ashfoxLeafBackDot);
float ashfoxLeafSssK = clamp((ashfoxLeafBackDot * 2.35 + ashfoxLeafWrap * 0.38) * ashfoxLeafTrans * ashfoxLeafDay * ashfoxLeafAtten * (0.22 + 0.98 * ashfoxLeafEdge), 0.0, 2.2);
reflectedLight.directDiffuse += diffuseColor.rgb * uLeafSunColor * ashfoxLeafWarmTint * ashfoxLeafSssK;
`;
