// Sky phase and day/night cloud shading; requires noise.
float ashfoxHgPhase(float cosTheta, float g) {
  float g2 = g * g;
  float denom = max(1.0 + g2 - 2.0 * g * cosTheta, 0.0001);
  return (1.0 - g2) / (12.5663706 * denom * sqrt(denom));
}

vec3 ashfoxEvalCloudDayNight(vec3 dayColor, vec3 nightColor, float sunElevation, float density) {
  float day = smoothstep(-0.12, 0.18, sunElevation);
  vec3 lit = mix(nightColor, dayColor, day);
  float nightShade = mix(0.35, 1.0, day);
  return lit * mix(1.0, nightShade, saturate(density));
}

float ashfoxCloudDensity(vec2 skyUv, float coverage, float gain) {
  float n = ashfoxFbm2(skyUv, gain);
  return smoothstep(1.0 - coverage, 1.0 - coverage + 0.35, n);
}
