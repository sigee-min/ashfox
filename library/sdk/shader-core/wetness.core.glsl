// Global rain wetness PBR; requires noise.
// Rain is gated strictly by _SKY_EXPOSURE; the cave-only _SKY_ACCESS never gates rain.
float ashfoxWetSkyMask(float skyExposure, float surfaceWetness, float dryCutoff) {
  if (surfaceWetness <= 0.0 || skyExposure <= dryCutoff) {
    return 0.0;
  }
  return saturate(surfaceWetness) * smoothstep(dryCutoff, 1.0, skyExposure);
}

float ashfoxWetPuddleMask(float wetMask, float puddleCoverage, float cavity, float upFacing) {
  if (wetMask <= 0.0 || puddleCoverage <= 0.0) {
    return 0.0;
  }
  float level = smoothstep(0.85, 0.97, upFacing);
  float threshold = 1.0 - puddleCoverage;
  return wetMask * level * smoothstep(threshold - 0.08, threshold + 0.08, cavity);
}

vec3 ashfoxWetRippleNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed) {
  vec2 local = fract(worldXZ) - 0.5;
  float t = fract(time * frequencySpeed.y + ashfoxHash21(floor(worldXZ)));
  float r = length(local);
  float ring = sin((r - t * 0.5) * frequencySpeed.x * 6.2831853) * (1.0 - t) * (1.0 - smoothstep(0.0, 0.5, r));
  vec2 dir = local / max(r, 0.0001);
  float amp = ring * saturate(rainIntensity) * 0.35;
  return normalize(vec3(dir.x * amp, 1.0, dir.y * amp));
}

float ashfoxWetVerticalSheen(float wetMask, float upFacing, float viewFresnel, float gain) {
  float vertical = 1.0 - saturate(abs(upFacing));
  return wetMask * vertical * viewFresnel * gain;
}

void ashfoxApplyWetnessPbr(inout vec3 albedo, inout float roughness, inout vec3 normal, float wetMask, float puddleMask, float porosity, vec4 darkenDropMinFlatten) {
  if (wetMask <= 0.0 && puddleMask <= 0.0) {
    return;
  }
  albedo *= 1.0 - darkenDropMinFlatten.x * saturate(porosity) * wetMask;
  float wetRough = max(roughness * (1.0 - darkenDropMinFlatten.y * wetMask), darkenDropMinFlatten.z);
  roughness = mix(min(roughness, wetRough), darkenDropMinFlatten.z, puddleMask);
  normal = normalize(mix(normal, vec3(0.0, 1.0, 0.0), ashfoxVec3(saturate(darkenDropMinFlatten.w * puddleMask))));
}
