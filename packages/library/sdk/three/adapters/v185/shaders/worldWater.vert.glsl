#ifndef USE_UV1
attribute vec2 uv1;
#endif
attribute float _water_depth;
attribute vec3 _water_cascade;
attribute vec4 _sky_edge;
uniform float uTime;
uniform float uMotionSpeed;
attribute vec3 _water_motion;
uniform float uHasSkyAccess;
uniform float uHasSkyExposure;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
varying vec3 vCascade;
varying float vViewZ;
varying float vWaveCrest;
varying float vMarine;
varying float vSkyAccess;
varying float vSkyExposure;

// @ashfox:generated-start waterMotion
// Generated from packages/library/sdk/shader-core/waterMotion.core.glsl (glsl); do not edit.
// XZ in glTF world metres. Projection (1,0,0) selects displacement,
// (0,1,0) and (0,0,1) its analytic partials at fixed local parameters.
vec3 ashfoxSwell(vec2 p, vec2 dir, float k, float travel, float steep, float weight, vec2 gain, vec3 projection) {
  float phase = k * (dot(dir, p) - travel);
  float s = sin(phase);
  float c = cos(phase);
  float gradient = k * dot(dir, projection.yz);
  float lateral = steep * gain.y * (projection.x * c - gradient * s) / k;
  float height = 0.032 * weight * gain.x * (projection.x * s + gradient * c);
  return vec3(dir.x * lateral, height, dir.y * lateral);
}

float ashfoxChop(vec2 p, vec2 axis, float travel, vec3 projection) {
  float phase = dot(axis, p) - travel;
  return projection.x * sin(phase) + dot(axis, projection.yz) * cos(phase);
}

// _WATER_DEPTH = round(metres * 64) + marine. _WATER_MOTION = height,
// choppiness and clock multiplier. Cascade XY carries crest and fall.
vec3 ashfoxWaterMotion(vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec3 motion, float seconds, vec3 projection) {
  float marine = fract(packedDepth);
  float shoreDamp = smoothstep(0.05, 0.95, floor(packedDepth) / 64.0);
  float crest = clamp(max(cascadeMask.x * 2.0, cascadeMask.y * 20.0), 0.0, 1.0);
  float scale = shoreDamp * (1.0 - crest) * max(motion.x, 0.0);
  float chop = clamp(motion.y / 0.35, 0.15, 3.0);
  float t = seconds * motion.z;
  vec2 gain = vec2(scale * marine, shoreDamp * (1.0 - crest) * min(1.0, motion.x * chop) * marine);
  vec3 disp = ashfoxSwell(p, vec2(0.860129, 0.510077), 0.46542113, 4.591044 * t, 0.22, 0.48, gain, projection);
  disp += ashfoxSwell(p, vec2(0.419058, -0.907959), 0.87266463, 3.3528245 * t * 1.15, 0.18, 0.32, gain, projection);
  disp += ashfoxSwell(p, vec2(-0.769039, 0.639201), 1.61107316, 2.467612 * t * 1.32, 0.14, 0.20, gain, projection);
  float speed = sqrt(dot(flow, flow));
  vec2 dir = flow / max(speed, 0.0001);
  vec2 side = vec2(-dir.y, dir.x);
  float a = ashfoxChop(p, dir * 2.4 + side * 1.1, t * 3.8, projection);
  float b = ashfoxChop(p, dir * 4.3 - side * 1.7, t * 5.2, projection);
  float river = (1.0 - marine) * smoothstep(0.02, 0.35, speed) * scale;
  return disp + vec3(0.0, (a * 0.62 + b * 0.38) * 0.011 * river * chop, 0.0);
}

vec3 ashfoxWaterNormal(vec3 n, vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec3 motion, float seconds) {
  vec3 dx = vec3(1.0, 0.0, 0.0) + ashfoxWaterMotion(p, flow, packedDepth, cascadeMask, motion, seconds, vec3(0.0, 1.0, 0.0));
  vec3 dz = vec3(0.0, 0.0, 1.0) + ashfoxWaterMotion(p, flow, packedDepth, cascadeMask, motion, seconds, vec3(0.0, 0.0, 1.0));
  return normalize(n + (cross(dz, dx) - vec3(0.0, 1.0, 0.0)) * n.y);
}
// @ashfox:generated-end waterMotion

float waveFade(float meters) {
  return 1.0 - smoothstep(16.0, 56.0, meters);
}

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec3 wn = normalize(mat3(modelMatrix) * normal);
  float seconds = uTime * uMotionSpeed;
  float fade = waveFade(distance(cameraPosition, wp.xyz));
  vec3 disp = vec3(0.0);
  if (fade > 0.0) {
    disp = fade * ashfoxWaterMotion(wp.xz, uv1, _water_depth, _water_cascade.xy, _water_motion, seconds, vec3(1.0, 0.0, 0.0));
    wn = normalize(mix(wn, ashfoxWaterNormal(wn, wp.xz, uv1, _water_depth, _water_cascade.xy, _water_motion, seconds), fade));
    wp.xyz += disp;
  }
  vWaveCrest = clamp(disp.y / max(0.032 * _water_motion.x, 0.001), 0.0, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = wn;
  vUv = uv;
  vFlow = uv1;
  vDepth = floor(_water_depth) / 64.0;
  vMarine = fract(_water_depth);
  vCascade = _water_cascade;
  vSkyAccess = uHasSkyAccess > 0.5 ? clamp(_sky_edge.x, 0.03, 1.0) : 1.0;
  vSkyExposure = uHasSkyExposure > 0.5 ? clamp(_sky_edge.y, 0.0, 1.0) : vSkyAccess;
  vec4 viewPos = viewMatrix * wp;
  vViewZ = max(-viewPos.z, 0.001);
  gl_Position = projectionMatrix * viewPos;
}
