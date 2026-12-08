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
float skyLum = clamp(dot(uAerialHorizon, vec3(0.2126, 0.7152, 0.0722)) * 2.2, 0.0, 1.0);
float fgClear = smoothstep(uAerialNear, uAerialMid, aerialDist);
float farMix = smoothstep(uAerialMid * 0.75, uAerialFar, aerialDist);
float heightRel = max(aerialWp.y - cameraPosition.y + 18.0, 0.0);
float heightAtten = mix(0.64, 1.18, exp(-heightRel * 0.0075));
float rayleighT = clamp(1.0 - exp(-max(aerialDist - uAerialNear, 0.0) * uAerialFogDensity * 1.65 * heightAtten), 0.0, 0.90) * fgClear * uAerialRayleighGain;
float rayUp = clamp(aerialDir.y, 0.0, 1.0);
vec3 skyGrad = mix(uAerialHorizon, uAerialZenith, 1.0 - exp(-rayUp * 5.2));
vec3 coolTint = mix(uAerialHorizon, vec3(0.50, 0.66, 0.84), 0.35 * skyLum);
vec3 midSteel = mix(uAerialZenith * 1.08, coolTint, 0.56);
vec3 farHaze = mix(skyGrad, uAerialFog, 0.44);
vec3 scatterCol = mix(midSteel, farHaze, farMix);
float m = max(dot(aerialDir, uAerialSunDir), 0.0);
float m2 = m * m;
float m4 = m2 * m2;
float m8 = m4 * m4;
float m24 = m8 * m8 * m8;
float miePhase = m4 * 0.42 + m24 * 0.38;
scatterCol += uAerialSunColor * miePhase * uAerialMieGain * farMix * skyLum;
vec3 subShadow = vec3(0.0024, 0.0034, 0.0056);
float subMix = clamp(max(1.0 - vAshfoxSkyAccess, uCameraSubterraneanFactor * 0.85), 0.0, 1.0);
scatterCol = mix(scatterCol, subShadow, subMix);
float aerialFogD = uAerialFogDensity * max(-mvPosition.z, 0.0);
float expFog = 1.0 - exp(-(aerialFogD * aerialFogD));
float horizonBlend = smoothstep(uAerialMid * 0.65, uAerialFar * 0.82, aerialDist) * 0.78;
vAshfoxAerial = vec4(scatterCol, clamp(max(max(rayleighT, expFog), horizonBlend), 0.0, 0.96));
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
