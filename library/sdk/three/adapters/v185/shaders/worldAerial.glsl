// @section vert_pars
#ifdef ASHFOX_HAS_SKY_ACCESS
attribute float _sky_access;
#endif
uniform vec3 uAerialZenith;
uniform vec3 uAerialHorizon;
uniform vec3 uAerialFog;
uniform vec3 uAerialSunDir;
uniform vec3 uAerialSunColor;
uniform float uAerialFogDensity;
uniform float uAerialHeightFalloff;
uniform float uAerialMieHalo;
uniform float uAerialRefY;
uniform float uAerialMistAltitude;
uniform float uAerialMistDensity;
uniform float uCameraSubterraneanFactor;
varying float vAshfoxSkyAccess;
varying vec4 vAshfoxAerial;

// @ashfox:generated-start aerial
// Generated from library/sdk/shader-core/aerial.core.glsl (glsl); do not edit.
// Aerial perspective & exponential height fog. Sky access is cave-only: it darkens aerial haze, never gates rain.
float ashfoxAerialMiePhase(float sunDot) {
  float m2 = sunDot * sunDot;
  float m4 = m2 * m2;
  float m8 = m4 * m4;
  return m4 * 0.42 + m8 * m8 * m8 * 0.38;
}

float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
  return clamp(max(1.0 - skyAccess, cameraSubterranean * 0.85), 0.0, 1.0);
}

vec3 ashfoxAerialSubShadow(vec3 scatter, float subMix) {
  return mix(scatter, vec3(0.0024, 0.0034, 0.0056), subMix);
}

// Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
float ashfoxHeightFogOpticalDepth(
  float dist,
  float camY,
  float worldY,
  float refY,
  float density,
  float heightFalloff
) {
  float d = max(dist, 0.0);
  float rho = max(density, 0.0);
  if (d <= 0.0 || rho <= 0.0) {
    return 0.0;
  }
  float k = max(heightFalloff, 0.0001);
  float h0 = max(camY - refY, 0.0);
  float dh = worldY - camY;
  float x = clamp(k * dh, -12.0, 12.0);
  float hTerm = abs(x) > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
  return rho * d * exp(-clamp(k * h0, 0.0, 12.0)) * hTerm;
}

// Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
vec4 ashfoxEvalAerialFog(
  vec3 viewDir,
  float dist,
  float camY,
  float worldY,
  float refY,
  float density,
  float heightFalloff,
  float mistAltitude,
  float mistDensity,
  vec3 zenith,
  vec3 horizon,
  vec3 fogColor,
  vec3 sunDir,
  vec3 sunColor,
  float mieHalo,
  float skyAccess,
  float cameraSubterranean
) {
  float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
  if (mistDensity > 0.0) {
    float mistFalloff = max(heightFalloff * 3.0, 0.04);
    float mistCam = max(camY - mistAltitude, 0.0);
    float mistDh = max(worldY - mistAltitude, 0.0) - mistCam;
    float mx = clamp(mistFalloff * mistDh, -12.0, 12.0);
    float mTerm = abs(mx) > 0.001 ? (1.0 - exp(-mx)) / mx : 1.0 - 0.5 * mx + mx * mx * 0.1666667;
    od += mistDensity * max(dist, 0.0) * exp(-clamp(mistFalloff * mistCam, 0.0, 12.0)) * mTerm;
  }
  float fogAlpha = clamp(1.0 - exp(-od), 0.0, 1.0);
  float rayUp = clamp(viewDir.y, 0.0, 1.0);
  float skyLum = clamp(dot(horizon, vec3(0.2126, 0.7152, 0.0722)) * 2.2, 0.0, 1.0);
  vec3 skyGrad = mix(horizon, zenith, 1.0 - exp(-rayUp * 5.0));
  vec3 inscatter = mix(skyGrad, fogColor, 0.45);
  float sunDot = max(dot(viewDir, sunDir), 0.0);
  float miePhase = ashfoxAerialMiePhase(sunDot);
  inscatter += sunColor * miePhase * (0.14 + clamp(mieHalo, 0.0, 1.5) * 0.42) * skyLum;
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  inscatter = ashfoxAerialSubShadow(inscatter, subMix);
  return vec4(inscatter, min(fogAlpha, 0.96));
}

// Terrain-array mid/far scatter palette (Godot 4, Unity 6) with the sun Mie lobe.
vec3 ashfoxAerialTerrainScatter(vec3 zenith, vec3 horizon, vec3 fogColor, vec3 sunColor, float sunDot, float farMix) {
  vec3 midSteel = mix(zenith * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon, 0.28), 0.54);
  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), horizon, 0.65), fogColor, 0.42);
  return mix(midSteel, farHaze, farMix) + sunColor * ashfoxAerialMiePhase(sunDot) * 0.28 * farMix;
}
// @ashfox:generated-end aerial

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
vAshfoxAerial = ashfoxEvalAerialFog(
  aerialDir,
  aerialDist,
  cameraPosition.y,
  aerialWp.y,
  uAerialRefY,
  uAerialFogDensity,
  uAerialHeightFalloff,
  uAerialMistAltitude,
  uAerialMistDensity,
  uAerialZenith,
  uAerialHorizon,
  uAerialFog,
  uAerialSunDir,
  uAerialSunColor,
  uAerialMieHalo,
  vAshfoxSkyAccess,
  uCameraSubterraneanFactor
);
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
