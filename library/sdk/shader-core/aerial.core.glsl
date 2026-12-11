// Aerial perspective & exponential height fog. Sky access is cave-only: it darkens aerial haze, never gates rain.
float ashfoxAerialMiePhase(float sunDot) {
  float m2 = sunDot * sunDot;
  float m4 = m2 * m2;
  float m8 = m4 * m4;
  return m4 * 0.42 + m8 * m8 * m8 * 0.38;
}

float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
  return saturate(max(1.0 - skyAccess, cameraSubterranean * 0.85));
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
  float fogAlpha = saturate(1.0 - exp(-od));
  float rayUp = saturate(viewDir.y);
  float skyLum = saturate(dot(horizon, vec3(0.2126, 0.7152, 0.0722)) * 2.2);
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
