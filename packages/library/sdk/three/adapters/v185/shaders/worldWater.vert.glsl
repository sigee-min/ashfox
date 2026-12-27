#ifndef USE_UV1
attribute vec2 uv1;
#endif
attribute float _water_depth;
attribute vec3 _water_cascade;
attribute vec4 _sky_edge;
uniform float uTime;
uniform vec4 uBodyMotion[ASHFOX_WATER_BODIES];
flat varying int vWaterBody;
uniform vec4 uBodyWaves[ASHFOX_WATER_BODIES];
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
// Every wave runs at the speed of a deep water wave of its length; depth does not slow it.
vec3 ashfoxSwell(vec2 p, vec2 dir, float k, float seconds, float steep, float amp, vec3 projection) {
  float phase = k * dot(dir, p) - sqrt(9.81 * k) * seconds;
  float s = sin(phase);
  float c = cos(phase);
  float gradient = k * dot(dir, projection.yz);
  float lateral = steep * (projection.x * c - gradient * s) / k;
  float height = amp * (projection.x * s + gradient * c);
  return vec3(dir.x * lateral, height, dir.y * lateral);
}

float ashfoxChop(vec2 p, vec2 axis, float travel, vec3 projection) {
  float phase = dot(axis, p) - travel;
  return projection.x * sin(phase) + dot(axis, projection.yz) * cos(phase);
}

// _WATER_DEPTH = round(metres * 64) + marine. _WATER_MOTION = length (m) and
// amplitude (m) of the swell, its steepness (1 folds the crests) and the ripple
// slope. Cascade XY carries crest and fall. The two shorter swells keep fixed
// shares of the longest one's length, the amplitude and the steepness.
// A vertex that states no wave length (zero) is still water.
vec3 ashfoxWaterMotion(vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec4 motion, float seconds, vec3 projection) {
  float marine = fract(packedDepth);
  float shoreDamp = smoothstep(0.05, 0.95, floor(packedDepth) / 64.0);
  float crest = clamp(max(cascadeMask.x * 2.0, cascadeMask.y * 20.0), 0.0, 1.0);
  float damp = shoreDamp * (1.0 - crest) * step(0.001, motion.x);
  float k = 6.2831853 / max(motion.x, 0.001);
  float amp = motion.y * damp * marine;
  float steep = motion.z * damp * marine / 0.54;
  vec3 disp = ashfoxSwell(p, vec2(0.860129, 0.510077), k, seconds, 0.22 * steep, 0.48 * amp, projection);
  disp += ashfoxSwell(p, vec2(0.419058, -0.907959), k * (13.5 / 7.2), seconds, 0.18 * steep, 0.32 * amp, projection);
  disp += ashfoxSwell(p, vec2(-0.769039, 0.639201), k * (13.5 / 3.9), seconds, 0.14 * steep, 0.20 * amp, projection);
  float speed = sqrt(dot(flow, flow));
  vec2 dir = flow / max(speed, 0.0001);
  vec2 side = vec2(-dir.y, dir.x);
  vec2 axisA = dir * 2.4 + side * 1.1;
  vec2 axisB = dir * 4.3 - side * 1.7;
  float a = ashfoxChop(p, axisA, sqrt(9.81 * length(axisA)) * seconds, projection);
  float b = ashfoxChop(p, axisB, sqrt(9.81 * length(axisB)) * seconds, projection);
  float river = (1.0 - marine) * smoothstep(0.02, 0.35, speed) * damp;
  return disp + vec3(0.0, (a * 0.62 + b * 0.38) * (0.011 / 0.065) * motion.w * river, 0.0);
}

void ashfoxSwellFrame(vec2 p, vec2 dir, float k, float seconds, float steep, float hAmp, inout vec3 disp, inout vec3 dx, inout vec3 dz) {
  float phase = k * dot(dir, p) - sqrt(9.81 * k) * seconds;
  float s = sin(phase);
  float c = cos(phase);
  float latAmp = steep / k;
  float dLat = -latAmp * k * s;
  float dH = hAmp * k * c;
  disp += vec3(dir.x * latAmp * c, hAmp * s, dir.y * latAmp * c);
  dx += vec3(dir.x * dLat * dir.x, dH * dir.x, dir.y * dLat * dir.x);
  dz += vec3(dir.x * dLat * dir.y, dH * dir.y, dir.y * dLat * dir.y);
}

void ashfoxChopFrame(vec2 p, vec2 axis, float travel, float amp, inout float dispY, inout float dyDx, inout float dyDz) {
  float phase = dot(axis, p) - travel;
  float c = cos(phase) * amp;
  dispY += sin(phase) * amp;
  dyDx += axis.x * c;
  dyDz += axis.y * c;
}

// Evaluates wave displacement and analytic normal together in one pass (single sin/cos per term).
void ashfoxWaterSurface(vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec4 motion, float seconds, vec3 baseNormal, out vec3 outDisp, out vec3 outNormal) {
  float marine = fract(packedDepth);
  float shoreDamp = smoothstep(0.05, 0.95, floor(packedDepth) / 64.0);
  float crest = clamp(max(cascadeMask.x * 2.0, cascadeMask.y * 20.0), 0.0, 1.0);
  float damp = shoreDamp * (1.0 - crest) * step(0.001, motion.x);
  float k = 6.2831853 / max(motion.x, 0.001);
  float amp = motion.y * damp * marine;
  float steep = motion.z * damp * marine / 0.54;
  vec3 disp = vec3(0.0);
  vec3 dx = vec3(1.0, 0.0, 0.0);
  vec3 dz = vec3(0.0, 0.0, 1.0);
  ashfoxSwellFrame(p, vec2(0.860129, 0.510077), k, seconds, 0.22 * steep, 0.48 * amp, disp, dx, dz);
  ashfoxSwellFrame(p, vec2(0.419058, -0.907959), k * (13.5 / 7.2), seconds, 0.18 * steep, 0.32 * amp, disp, dx, dz);
  ashfoxSwellFrame(p, vec2(-0.769039, 0.639201), k * (13.5 / 3.9), seconds, 0.14 * steep, 0.20 * amp, disp, dx, dz);
  float speed = sqrt(dot(flow, flow));
  vec2 dir = flow / max(speed, 0.0001);
  vec2 side = vec2(-dir.y, dir.x);
  float river = (1.0 - marine) * smoothstep(0.02, 0.35, speed) * damp * (0.011 / 0.065) * motion.w;
  vec2 axisA = dir * 2.4 + side * 1.1;
  vec2 axisB = dir * 4.3 - side * 1.7;
  float chopY = 0.0;
  float chopDx = 0.0;
  float chopDz = 0.0;
  ashfoxChopFrame(p, axisA, sqrt(9.81 * length(axisA)) * seconds, 0.62 * river, chopY, chopDx, chopDz);
  ashfoxChopFrame(p, axisB, sqrt(9.81 * length(axisB)) * seconds, 0.38 * river, chopY, chopDx, chopDz);
  disp.y += chopY;
  dx.y += chopDx;
  dz.y += chopDz;
  outDisp = disp;
  outNormal = normalize(baseNormal + (cross(dz, dx) - vec3(0.0, 1.0, 0.0)) * baseNormal.y);
}

vec3 ashfoxWaterNormal(vec3 n, vec2 p, vec2 flow, float packedDepth, vec2 cascadeMask, vec4 motion, float seconds) {
  vec3 disp;
  vec3 normal;
  ashfoxWaterSurface(p, flow, packedDepth, cascadeMask, motion, seconds, n, disp, normal);
  return normal;
}
// @ashfox:generated-end waterMotion

float waveFade(float meters) {
  return 1.0 - smoothstep(16.0, 56.0, meters);
}

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec3 wn = normalize(mat3(modelMatrix) * ashfoxNormal(normal));
  vUv = _water_cascade.y > 0.0
    ? vec2(dot(wp.xz, vec2(wn.z, -wn.x)), uv.x + uv.y / 64.0)
    : uv / 64.0;
  vWaterBody = int(floor(uv1.y * 255.0 + 0.5));
  float heading = uv1.x * 6.2831853;
  vec2 flow = uv1.x > 0.0 ? vec2(cos(heading), sin(heading)) : vec2(0.0);
  vec4 waves = uBodyWaves[vWaterBody];
  float seconds = uTime * uBodyMotion[vWaterBody].x;
  float fade = waveFade(distance(cameraPosition, wp.xyz));
  vWaveCrest = 0.0;
  if (waves.x > 0.0 && fade > 0.0) {
    vec3 waveDisp;
    vec3 waveNormal;
    ashfoxWaterSurface(wp.xz, flow * uBodyMotion[vWaterBody].y, _water_depth, _water_cascade.xy, waves, seconds, wn, waveDisp, waveNormal);
    vec3 disp = fade * waveDisp;
    wn = normalize(mix(wn, waveNormal, fade));
    wp.xyz += disp;
    vWaveCrest = clamp(disp.y / max(waves.y, 0.001), 0.0, 1.0);
  }
  vWorldPos = wp.xyz;
  vWorldNormal = wn;
  vFlow = flow;
  vDepth = floor(_water_depth) / 64.0;
  vMarine = fract(_water_depth);
  vCascade = _water_cascade;
  vSkyAccess = uHasSkyAccess > 0.5 ? clamp(_sky_edge.x, 0.0, 1.0) : 1.0;
  vSkyExposure = uHasSkyExposure > 0.5 ? clamp(_sky_edge.y, 0.0, 1.0) : vSkyAccess;
  vec4 viewPos = viewMatrix * wp;
  vViewZ = max(-viewPos.z, 0.001);
  gl_Position = projectionMatrix * viewPos;
}
