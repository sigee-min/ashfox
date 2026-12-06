// @section vert_pars
#ifdef ASHFOX_HAS_SKY_ACCESS
attribute float _sky_access;
#endif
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
uniform float uAerialFogDensity;
uniform float uCameraSubterraneanFactor;
varying float vAshfoxSkyAccess;
varying vec4 vAshfoxAerial;

// @section vert_body
#include <worldpos_vertex>
#ifdef ASHFOX_HAS_SKY_ACCESS
vAshfoxSkyAccess = clamp(_sky_access, 0.03, 1.0);
#else
vAshfoxSkyAccess = 1.0;
#endif
vec4 aerialWp = vec4(transformed, 1.0);
#ifdef USE_BATCHING
aerialWp = batchingMatrix * aerialWp;
#endif
#ifdef USE_INSTANCING
aerialWp = instanceMatrix * aerialWp;
#endif
aerialWp = modelMatrix * aerialWp;
#ifdef USE_FOG
vec3 aerialVec = aerialWp.xyz - cameraPosition;
float aerialDist = length(aerialVec);
vec3 aerialDir = aerialVec / max(aerialDist, 0.0001);
float fgClear = smoothstep(uAerialNear, uAerialMid, aerialDist);
float farMix = smoothstep(uAerialMid, uAerialFar, aerialDist);
float rayleighT = clamp(1.0 - exp(-max(aerialDist - uAerialNear, 0.0) * uAerialFogDensity * 1.15), 0.0, 0.88) * fgClear * uAerialRayleighGain;
vec3 midSteel = mix(uAerialZenith * 1.12, mix(vec3(0.46, 0.62, 0.82), uAerialHorizon, 0.28), 0.54);
vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), uAerialHorizon, 0.65), uAerialFog, 0.42);
vec3 scatterCol = mix(midSteel, farHaze, farMix);
float m = max(dot(aerialDir, uAerialSunDir), 0.0);
float m2 = m * m;
float m4 = m2 * m2;
float m8 = m4 * m4;
float m24 = m8 * m8 * m8;
float miePhase = m4 * 0.42 + m24 * 0.38;
scatterCol += uAerialSunColor * miePhase * uAerialMieGain * farMix;
vec3 subShadow = vec3(0.0024, 0.0034, 0.0056);
float subMix = clamp(max(1.0 - vAshfoxSkyAccess, uCameraSubterraneanFactor * 0.85), 0.0, 1.0);
scatterCol = mix(scatterCol, subShadow, subMix);
float aerialFogD = uAerialFogDensity * max(-mvPosition.z, 0.0);
float expFog = 1.0 - exp(-(aerialFogD * aerialFogD));
vAshfoxAerial = vec4(scatterCol, clamp(max(rayleighT, expFog), 0.0, 0.96));
#else
vAshfoxAerial = vec4(0.0);
#endif

// @section frag_pars
varying float vAshfoxSkyAccess;
varying vec4 vAshfoxAerial;

// @section lights_body
#include <aomap_fragment>
float ashfoxSkyAtten = clamp(vAshfoxSkyAccess, 0.03, 1.0);
reflectedLight.indirectDiffuse *= ashfoxSkyAtten;
reflectedLight.indirectSpecular *= ashfoxSkyAtten;

// @section frag_body
#ifdef USE_FOG
  gl_FragColor.rgb = mix(gl_FragColor.rgb, vAshfoxAerial.rgb, vAshfoxAerial.a);
#endif
