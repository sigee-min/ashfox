// Aerial perspective. _SKY_ACCESS is cave-only and gates aerial haze, never rain.
float ashfoxEvalSkyAccessMask(float skyAccess) {
  return smoothstep(0.05, 0.6, saturate(skyAccess));
}

vec3 ashfoxEvalAerialScatter(vec3 color, vec3 rayleighColor, vec3 mieColor, float distMeters, vec2 nearFarMeters, vec2 rayleighMieGain, float skyAccessMask) {
  float span = max(nearFarMeters.y - nearFarMeters.x, 0.001);
  float t = saturate((distMeters - nearFarMeters.x) / span);
  float haze = 1.0 - exp(-3.0 * t);
  vec3 inscatter = rayleighColor * (rayleighMieGain.x * haze) + mieColor * (rayleighMieGain.y * haze * haze);
  return mix(color, color * (1.0 - haze) + inscatter, saturate(haze * skyAccessMask));
}
