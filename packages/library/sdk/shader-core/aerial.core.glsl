// Aerial perspective & exponential height fog. Sky access is cave-only: it darkens aerial haze, never gates rain.
float ashfoxAerialSubMix(float skyAccess, float cameraSubterranean) {
  return saturate(max(1.0 - skyAccess, cameraSubterranean * 0.85));
}

vec3 ashfoxAerialSubShadow(vec3 scatter, float subMix) {
  return mix(scatter, vec3(0.0024, 0.0034, 0.0056), subMix);
}

// Closed-form exponential height-fog optical depth along ray (camY -> worldY) over dist.
float ashfoxHeightFogOpticalDepth(float dist, float camY, float worldY, float refY, float density, float heightFalloff) {
  float d = max(dist, 0.0);
  float rho = max(density, 0.0);
  if (d <= 0.0 || rho <= 0.0) { return 0.0; }
  // Density is capped at rho below refY. Sort endpoints so the integral
  // is orientation independent, then integrate the two actual segment lengths.
  float lo = min(camY, worldY) - refY;
  float hi = max(camY, worldY) - refY;
  if (hi <= 0.0) { return rho * d; }
  float k = max(heightFalloff, 0.0);
  float below = ashfoxSelect(lo < 0.0, -lo / (hi - lo), 0.0);
  float h0 = max(lo, 0.0);
  float x = k * (hi - h0);
  float hTerm = ashfoxSelect(x > 0.001, (1.0 - exp(-x)) / x, 1.0 - 0.5 * x + x * x * 0.1666667);
  return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
}

// Share of a sight line past the clear air. It starts at zero.
float ashfoxAerialOnset(float clearAirM, float dist) {
  return ashfoxSelect(dist > clearAirM, 1.0 - clearAirM / dist, 0.0);
}

// Opacity of height fog and valley mist beyond the clear air, in metres. The onset
// scales the optical depth, so the veil leaves zero without a kink.
float ashfoxAerialVeil(float clearAirM, float dist, float camY, float worldY, float refY, float density, float heightFalloff, float mistAltitude, float mistDensity) {
  float onset = ashfoxAerialOnset(clearAirM, dist);
  if (onset <= 0.0) { return 0.0; }
  float y0 = mix(worldY, camY, onset);
  float segDist = dist - clearAirM;
  float od = ashfoxHeightFogOpticalDepth(segDist, y0, worldY, refY, density, heightFalloff);
  od += ashfoxHeightFogOpticalDepth(segDist, y0, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04));
  return min(1.0 - exp(-od * onset), 0.96);
}

vec4 ashfoxEvalAerialFog(float clearAirM, float dist, float camY, float worldY, float refY, float density, float heightFalloff, float mistAltitude, float mistDensity, vec3 skyScatter, float skyAccess, float cameraSubterranean) {
  float fogAlpha = ashfoxAerialVeil(clearAirM, dist, camY, worldY, refY, density, heightFalloff, mistAltitude, mistDensity);
  if (fogAlpha <= 0.0) { return vec4(0.0, 0.0, 0.0, 0.0); }
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  vec3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
  return vec4(inscatter, fogAlpha);
}

// Shared zero-loop physical-sky aerial perspective, height fog, and valley mist (Three.js).
vec4 ashfoxEvalNativeAerial(float clearAirM, vec3 camPos, vec3 worldPos, float refY, float density, float heightFalloff, vec2 valleyMist, vec3 horizonBase, vec3 horizonRayleigh, vec3 horizonMie, vec3 upperRayleigh, vec3 sunDir, float skyAccess, float cameraSubterranean) {
  vec3 ray = worldPos - camPos;
  float dist = length(ray);
  vec3 dir = ray / max(dist, 0.0001);
  float sunLen = length(sunDir);
  vec3 sDir = ashfoxSelect(sunLen > 0.0001, sunDir / sunLen, vec3(0.0, 1.0, 0.0));
  float cosTheta = clamp(dot(dir, sDir), -1.0, 1.0);
  float dm = max(clamp(dir.y, 0.001, 1.0) - 0.001, 0.0);
  float phaseR = 0.0596831 * (1.0 + cosTheta * cosTheta);
  // Cornette-Shanks Mie phase with anisotropy g derived from the physical Mie-to-total scattering ratio.
  float mieRatio = length(horizonMie) / max(length(horizonRayleigh) + length(horizonMie), 0.0001);
  float g = clamp(0.76 + 0.06 * smoothstep(0.18, 0.45, mieRatio), 0.72, 0.86);
  float g2 = g * g;
  float phaseM = 0.1193662 * (1.0 - g2) * (1.0 + cosTheta * cosTheta) / ((2.0 + g2) * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
  vec3 rVec = mix(horizonRayleigh, upperRayleigh, saturate(dm / 0.139));
  vec3 mVec = horizonMie / (1.0 + dm * 38.0);
  vec3 scatter = max(horizonBase + rVec * phaseR + mVec * phaseM, vec3(0.0, 0.0, 0.0));
  return ashfoxEvalAerialFog(clearAirM, dist, camPos.y, worldPos.y, refY, density, heightFalloff, valleyMist.x, valleyMist.y, scatter, skyAccess, cameraSubterranean);
}
