#ifndef USE_UV1
attribute vec2 uv1;
#endif
attribute float _water_depth;
attribute vec3 _water_cascade;
uniform float uTime;
uniform float uFlowSpeed;
uniform float uWaveHeight;
uniform float uHasDepth;
uniform mat4 uReflMatrix;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
varying vec3 vCascade;
varying float vViewZ;
varying float vWaveCrest;
varying vec4 vReflCoord;

vec3 addGerstnerWave(vec2 xz, vec2 dir, float wl, float steep, float amp, float t, inout vec3 dX, inout vec3 dZ) {
  float k = 6.2831853 / wl;
  float c = sqrt(9.81 / k);
  float phase = k * (dot(dir, xz) - c * t);
  float sn = sin(phase);
  float cs = cos(phase);
  float q = steep / max(k * amp, 0.001);
  vec3 disp = vec3(dir.x * (q * amp) * cs, amp * sn, dir.y * (q * amp) * cs);
  float wa = k * amp;
  dX += vec3(-dir.x * dir.x * wa * sn * q, dir.x * wa * cs, -dir.x * dir.y * wa * sn * q);
  dZ += vec3(-dir.x * dir.y * wa * sn * q, dir.y * wa * cs, -dir.y * dir.y * wa * sn * q);
  return disp;
}

void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vec3 wn = normalize(mat3(modelMatrix) * normal);
  float isTop = smoothstep(0.25, 0.55, abs(wn.y));
  float depth = uHasDepth > 0.5 ? max(_water_depth, 0.0) : 1.0;
  float shoreDamp = uHasDepth > 0.5 ? smoothstep(0.05, 0.95, depth) : 0.7;
  float riverDamp = 1.0 - smoothstep(0.18, 0.65, length(uv1));
  float cascMask = clamp(max(_water_cascade.x, _water_cascade.y), 0.0, 1.0);
  float waveMask = isTop * shoreDamp * riverDamp * (1.0 - cascMask) * max(uWaveHeight, 0.0);
  float t = uTime * max(uFlowSpeed, 0.0);

  vec3 dX = vec3(1.0, 0.0, 0.0);
  vec3 dZ = vec3(0.0, 0.0, 1.0);
  vec3 disp = vec3(0.0);
  if (waveMask > 0.002) {
    float baseAmp = 0.032 * waveMask;
    disp += addGerstnerWave(wp.xz, normalize(vec2(0.86, 0.51)), 11.5, 0.22, baseAmp * 0.45, t, dX, dZ);
    disp += addGerstnerWave(wp.xz, normalize(vec2(0.42, -0.91)), 6.8, 0.18, baseAmp * 0.28, t * 1.15, dX, dZ);
    disp += addGerstnerWave(wp.xz, normalize(vec2(-0.77, 0.64)), 4.1, 0.14, baseAmp * 0.17, t * 1.32, dX, dZ);
    disp += addGerstnerWave(wp.xz, normalize(vec2(0.19, 0.98)), 2.5, 0.10, baseAmp * 0.10, t * 1.48, dX, dZ);
    wp.xyz += disp;
    vec3 gNorm = normalize(cross(dZ, dX));
    wn = normalize(mix(wn, gNorm * (wn.y < 0.0 ? -1.0 : 1.0), clamp(waveMask * 0.85, 0.0, 0.85)));
  }

  vWaveCrest = clamp(disp.y / max(0.032 * max(uWaveHeight, 0.001), 0.001), 0.0, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = wn;
  vUv = uv;
  vFlow = uv1;
  vDepth = _water_depth;
  vCascade = _water_cascade;
  vec4 viewPos = viewMatrix * wp;
  vViewZ = max(-viewPos.z, 0.001);
  vReflCoord = uReflMatrix * wp;
  gl_Position = projectionMatrix * viewPos;
}
