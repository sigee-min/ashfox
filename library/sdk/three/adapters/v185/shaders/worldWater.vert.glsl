#ifndef USE_UV1
attribute vec2 uv1;
#endif
attribute float _water_depth;
attribute vec3 _water_cascade;
attribute float _sky_access;
attribute float _sky_exposure;
uniform float uTime;
uniform float uFlowSpeed;
uniform float uWaveHeight;
uniform float uChoppiness;
uniform float uHasDepth;
uniform float uHasSkyAccess;
uniform float uHasSkyExposure;
uniform float uCameraSubterraneanFactor;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uSkyColor;
uniform vec3 uHorizonColor;
uniform vec3 uFogColor;
uniform float uFogDensity;
uniform mat4 uReflMatrix;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying vec2 vUv;
varying vec2 vFlow;
varying float vDepth;
varying vec3 vCascade;
varying float vViewZ;
varying float vWaveCrest;
varying float vMarine;
varying vec4 vReflCoord;
varying float vSkyAccess;
varying float vSkyExposure;
varying vec4 vAshfoxAerial;

vec3 addGerstnerWave(vec2 xz, vec2 dir, float k, float c, float steep, float amp, float t, inout vec3 dX, inout vec3 dZ) {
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
  float rawD = max(_water_depth, 0.0);
  float marine = uHasDepth > 0.5 ? (rawD > 0.0 ? fract(rawD) : 0.0) : (1.0 - smoothstep(0.18, 0.65, length(uv1)));
  float depth = uHasDepth > 0.5 ? (rawD - marine) * 0.015625 : 1.0;
  float shoreDamp = uHasDepth > 0.5 ? smoothstep(0.05, 0.95, depth) : 0.7;
  float cascMask = (_water_cascade.x >= 0.5 || _water_cascade.y > 0.0) ? 1.0 : clamp(_water_cascade.x * 2.0, 0.0, 1.0);
  float waveScale = shoreDamp * (1.0 - cascMask) * max(uWaveHeight, 0.0);
  float flowLen = length(uv1);
  float oceanW = marine * waveScale;
  float riverW = (1.0 - marine) * smoothstep(0.02, 0.35, flowLen) * waveScale;
  float t = uTime * max(uFlowSpeed, 0.0);

  vec3 dX = vec3(1.0, 0.0, 0.0);
  vec3 dZ = vec3(0.0, 0.0, 1.0);
  vec3 disp = vec3(0.0);
  float chopScale = clamp(uChoppiness / 0.35, 0.15, 3.0);
  if (oceanW > 0.002) {
    float baseAmp = 0.032 * oceanW;
    disp += addGerstnerWave(wp.xz, vec2(0.860129, 0.510077), 0.46542113, 4.5910440, 0.22 * chopScale, baseAmp * 0.48, t, dX, dZ);
    disp += addGerstnerWave(wp.xz, vec2(0.419058, -0.907959), 0.87266463, 3.3528245, 0.18 * chopScale, baseAmp * 0.32, t * 1.15, dX, dZ);
    disp += addGerstnerWave(wp.xz, vec2(-0.769039, 0.639201), 1.61107316, 2.4676120, 0.14 * chopScale, baseAmp * 0.20, t * 1.32, dX, dZ);
  }
  if (riverW > 0.002 && flowLen > 0.001) {
    vec2 flowDir = uv1 / flowLen;
    float along = dot(wp.xz, flowDir);
    float across = dot(wp.xz, vec2(-flowDir.y, flowDir.x));
    float ph0 = along * 2.4 - t * 3.8 + across * 1.1;
    float ph1 = along * 4.3 - t * 5.2 - across * 1.7;
    float chopAmp = 0.011 * riverW * chopScale;
    disp.y += (sin(ph0) * 0.62 + sin(ph1) * 0.38) * chopAmp;
    float c0 = cos(ph0) * 0.62;
    float c1 = cos(ph1) * 0.38;
    float dAlong = (2.4 * c0 + 4.3 * c1) * chopAmp;
    float dAcross = (1.1 * c0 - 1.7 * c1) * chopAmp;
    dX.y += flowDir.x * dAlong - flowDir.y * dAcross;
    dZ.y += flowDir.y * dAlong + flowDir.x * dAcross;
  }
  if (oceanW > 0.002 || (riverW > 0.002 && flowLen > 0.001)) {
    wp.xyz += disp;
    vec3 gNorm = normalize(cross(dZ, dX));
    wn = normalize(mix(wn, gNorm * (wn.y < 0.0 ? -1.0 : 1.0), clamp(max(oceanW, riverW) * 0.85, 0.0, 0.85)));
  }

  vWaveCrest = clamp(disp.y / max(0.032 * max(uWaveHeight, 0.001), 0.001), 0.0, 1.0);
  vWorldPos = wp.xyz;
  vWorldNormal = wn;
  vUv = uv;
  vFlow = uv1;
  vDepth = depth;
  vMarine = marine;
  vCascade = _water_cascade;
  vSkyAccess = uHasSkyAccess > 0.5 ? clamp(_sky_access, 0.03, 1.0) : 1.0;
  vSkyExposure = uHasSkyExposure > 0.5 ? clamp(_sky_exposure, 0.0, 1.0) : vSkyAccess;
  vec3 aerialVec = wp.xyz - cameraPosition;
  float aerialDist = length(aerialVec);
  vec3 aerialDir = aerialVec / max(aerialDist, 0.0001);
  float fgClear = smoothstep(36.0, 210.0, aerialDist);
  float farMix = smoothstep(210.0, 860.0, aerialDist);
  float fogDen = max(uFogDensity, 0.0);
  float rayleighT = clamp(1.0 - exp(-max(aerialDist - 36.0, 0.0) * fogDen * 1.15), 0.0, 0.88) * fgClear * 0.88;
  vec3 midSteel = mix(uSkyColor * 1.12, mix(vec3(0.46, 0.62, 0.82), uHorizonColor, 0.28), 0.54);
  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), uHorizonColor, 0.65), uFogColor, 0.42);
  vec3 scatterCol = mix(midSteel, farHaze, farMix);
  float m = max(dot(aerialDir, normalize(uSunDir)), 0.0);
  float m2 = m * m;
  float m4 = m2 * m2;
  float m8 = m4 * m4;
  float m24 = m8 * m8 * m8;
  scatterCol += uSunColor * (m4 * 0.42 + m24 * 0.38) * 0.28 * farMix;
  vec3 subShadow = vec3(0.0024, 0.0034, 0.0056);
  float subMix = clamp(max(1.0 - vSkyAccess, uCameraSubterraneanFactor * 0.85), 0.0, 1.0);
  scatterCol = mix(scatterCol, subShadow, subMix);
  float aerialFogD = aerialDist * fogDen;
  float expFog = 1.0 - exp(-(aerialFogD * aerialFogD));
  vAshfoxAerial = vec4(scatterCol, clamp(max(rayleighT, expFog), 0.0, 0.96));
  vec4 viewPos = viewMatrix * wp;
  vViewZ = max(-viewPos.z, 0.001);
  vReflCoord = uReflMatrix * wp;
  gl_Position = projectionMatrix * viewPos;
}
