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
varying float vSkyAccess;
varying float vSkyExposure;

// @ashfox:generated-start waterMotion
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
    if (wn.y > 0.95 && _water_cascade.y == 0.0) {
      vec4 contact = ashfoxWaterSurfaceAt(wp.xz, wp.y, 1.0, waves.xy, seconds);
      float offshore = smoothstep(0.0, 1.2, vUv.x);
      waveDisp = mix(vec3(0.0, contact.y, 0.0), waveDisp, offshore);
      waveNormal = normalize(mix(vec3(-contact.w * 0.860129, 1.0, -contact.w * 0.510077), waveNormal, offshore));
    }
    vec3 disp = fade * waveDisp;
    wn = normalize(mix(wn, waveNormal, fade));
    wp.xyz += disp;
    vWaveCrest = clamp(disp.y / max(waves.y, 0.001), 0.0, 1.0);
  }
  vWorldPos = wp.xyz;
  vWorldNormal = wn;
  vFlow = flow;
  vDepth = floor(_water_depth) / 64.0;
  vCascade = _water_cascade;
  vSkyAccess = uHasSkyAccess > 0.5 ? clamp(_sky_edge.x, 0.0, 1.0) : 1.0;
  vSkyExposure = uHasSkyExposure > 0.5 ? clamp(_sky_edge.y, 0.0, 1.0) : vSkyAccess;
  vec4 viewPos = viewMatrix * wp;
  vViewZ = max(-viewPos.z, 0.001);
  gl_Position = projectionMatrix * viewPos;
}
