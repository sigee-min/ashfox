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
  // Density is capped at rho below refY. Sort endpoints so the integral
  // is orientation independent, then integrate the two actual segment lengths.
  float lo = min(camY, worldY) - refY;
  float hi = max(camY, worldY) - refY;
  if (hi <= 0.0) {
    return rho * d;
  }
  float k = max(heightFalloff, 0.0);
  float below = lo < 0.0 ? -lo / (hi - lo) : 0.0;
  float h0 = max(lo, 0.0);
  float x = k * (hi - h0);
  float hTerm = x > 0.001 ? (1.0 - exp(-x)) / x : 1.0 - 0.5 * x + x * x * 0.1666667;
  return rho * d * (below + (1.0 - below) * exp(-k * h0) * hTerm);
}

// Exponential height fog + optional valley mist combined with sky Rayleigh/Mie in-scatter.
vec4 ashfoxEvalAerialFog(
  float dist,
  float camY,
  float worldY,
  float refY,
  float density,
  float heightFalloff,
  float mistAltitude,
  float mistDensity,
  vec3 skyScatter,
  float skyAccess,
  float cameraSubterranean
) {
  float od = ashfoxHeightFogOpticalDepth(dist, camY, worldY, refY, density, heightFalloff);
  od += ashfoxHeightFogOpticalDepth(
    dist, camY, worldY, mistAltitude, mistDensity, max(heightFalloff * 3.0, 0.04)
  );
  float fogAlpha = saturate(1.0 - exp(-od));
  float subMix = ashfoxAerialSubMix(skyAccess, cameraSubterranean);
  vec3 inscatter = ashfoxAerialSubShadow(skyScatter, subMix);
  return vec4(inscatter, min(fogAlpha, 0.96));
}

// Shared native aerial perspective, height fog, and valley mist (Godot 4, Unity 6).
vec4 ashfoxEvalNativeAerial(
  vec3 camPos, vec3 worldPos, float midM, float farM, float refY, float density, float heightFalloff,
  vec2 valleyMist, vec3 zenith, vec3 horizon, vec3 fogColor, vec3 sunDir, vec3 sunColor,
  float skyAccess, float cameraSubterranean
) {
  vec3 ray = worldPos - camPos;
  float dist = length(ray);
  float farMix = smoothstep(midM, farM, dist);
  float sunLen = length(sunDir);
  float sunDot = max(dot(ray / max(dist, 0.0001), sunLen > 0.0001 ? sunDir / sunLen : vec3(0.0, 1.0, 0.0)), 0.0);
  vec3 midSteel = mix(zenith * 1.12, mix(vec3(0.46, 0.62, 0.82), horizon, 0.28), 0.54);
  vec3 farHaze = mix(mix(vec3(0.58, 0.74, 0.92), horizon, 0.65), fogColor, 0.42);
  vec3 scatter = mix(midSteel, farHaze, farMix) + sunColor * ashfoxAerialMiePhase(sunDot) * 0.28 * farMix;
  return ashfoxEvalAerialFog(
    dist, camPos.y, worldPos.y, refY, density, heightFalloff,
    valleyMist.x, valleyMist.y, scatter, skyAccess, cameraSubterranean
  );
}
