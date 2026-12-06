// @section vert_pars
varying vec3 vAerialWorldPos;

// @section vert_body
#include <worldpos_vertex>
vec4 aerialWp = vec4(transformed, 1.0);
#ifdef USE_INSTANCING
aerialWp = instanceMatrix * aerialWp;
#endif
aerialWp = modelMatrix * aerialWp;
vAerialWorldPos = aerialWp.xyz;

// @section frag_pars
uniform vec3 uAerialZenith;
uniform vec3 uAerialHorizon;
uniform vec3 uAerialFog;
uniform vec3 uAerialSunDir;
uniform vec3 uAerialSunColor;
uniform float uAerialNear;
uniform float uAerialMid;
uniform float uAerialFar;
uniform float uAerialRayleighGain;
uniform float uAerialMieGain;
varying vec3 vAerialWorldPos;

// @section frag_body
#ifdef USE_FOG
  vec3 aerialVec = vAerialWorldPos - cameraPosition;
  float aerialDist = length(aerialVec);
  vec3 aerialDir = aerialVec / max(aerialDist, 0.0001);
  float fgClear = smoothstep(uAerialNear, uAerialMid, aerialDist);
  float farMix = smoothstep(uAerialMid, uAerialFar, aerialDist);
  float rayleighT = clamp(1.0 - exp(-max(aerialDist - uAerialNear, 0.0) * fogDensity * 1.15), 0.0, 0.88) * fgClear * uAerialRayleighGain;
  vec3 midSteel = mix(uAerialZenith * 1.12, mix(vec3(0.46, 0.62, 0.82), uAerialHorizon, 0.28), 0.54);
  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), uAerialHorizon, 0.65), uAerialFog, 0.42);
  vec3 scatterCol = mix(midSteel, farHaze, farMix);
  float mieDot = max(dot(aerialDir, uAerialSunDir), 0.0);
  float miePhase = pow(mieDot, 4.0) * 0.42 + pow(mieDot, 24.0) * 0.38;
  scatterCol += uAerialSunColor * miePhase * uAerialMieGain * farMix;
  float expFog = 1.0 - exp(-fogDensity * fogDensity * vFogDepth * vFogDepth);
  float totalAerial = clamp(max(rayleighT, expFog), 0.0, 0.96);
  gl_FragColor.rgb = mix(gl_FragColor.rgb, scatterCol, totalAerial);
#endif
