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

vec2 ashfoxWetRingLayerGrad(vec2 worldXZ, float t, float scale, float speed, float freq) {
  vec2 uv = worldXZ * scale;
  vec2 cell = floor(uv);
  vec2 local = fract(uv);
  vec2 grad = vec2(0.0, 0.0);
  for (int dy = -1; dy <= 1; dy++) {
    for (int dx = -1; dx <= 1; dx++) {
      vec2 offset = vec2(float(dx), float(dy));
      vec2 id = cell + offset;
      float h0 = ashfoxHash21(id);
      float h1 = ashfoxHash21(id + vec2(17.13, 31.7));
      float h2 = ashfoxHash21(id + vec2(43.9, 11.4));
      float cycle = t * speed * (0.85 + 0.30 * h1) + h2;
      float age = fract(cycle);
      float dropSeed = floor(cycle);
      vec2 center = offset + vec2(
        0.2 + 0.6 * ashfoxHash21(id + vec2(dropSeed * 3.17, 1.3)),
        0.2 + 0.6 * ashfoxHash21(id + vec2(7.7, 19.3 + dropSeed * 5.23))
      );
      vec2 delta = local - center;
      float dist = length(delta);
      // Max radius 0.72 + half-width 0.18 = 0.90 stays strictly inside the 3x3 cell margin (> 1.18),
      // guaranteeing C1 continuity across tile and chunk boundaries.
      float radius = age * 0.72;
      float band = dist - radius;
      float ageEnv = smoothstep(0.0, 0.08, age) * (1.0 - age) * (1.0 - age);
      float radialEnv = 1.0 - smoothstep(0.0, 0.18, abs(band));
      radialEnv *= radialEnv;
      float centerFade = smoothstep(0.0, 0.06, dist);
      vec2 radialDir = delta / max(dist, 0.001);
      float amp = (0.55 + 0.45 * h0) * ageEnv * radialEnv * centerFade;
      grad += radialDir * (sin(band * freq) * amp);
    }
  }
  return grad;
}

vec3 ashfoxWetRippleNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed) {
  float rain = saturate(rainIntensity);
  if (rain <= 0.0 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float scale = clamp(frequencySpeed.x * 0.16, 0.45, 2.2);
  float speed = frequencySpeed.y * 0.65;
  vec2 grad = ashfoxWetRingLayerGrad(worldXZ, time, scale, speed, 34.0) * 0.68
    + ashfoxWetRingLayerGrad(worldXZ + vec2(3.71, 5.19), time + 0.37, scale * 1.55, speed * 1.27, 40.0) * 0.32;
  float amp = rain * 0.22;
  return normalize(vec3(grad.x * amp, 1.0, grad.y * amp));
}

// Shared pooled-film world normal starting from flattened (0, 1, 0),
// filtered smoothly by world-space pixel footprint so distant films stay calm.
vec3 ashfoxWetPoolNormal(vec2 worldXZ, float time, float rainIntensity, vec2 frequencySpeed, float footprint) {
  float rain = saturate(rainIntensity);
  if (rain <= 0.001 || frequencySpeed.y <= 0.0) {
    return vec3(0.0, 1.0, 0.0);
  }
  float filterFade = 1.0 - smoothstep(0.08, 0.42, max(footprint, 0.0));
  if (filterFade <= 0.001) {
    return vec3(0.0, 1.0, 0.0);
  }
  vec3 ripN = ashfoxWetRippleNormal(worldXZ, time, rain, frequencySpeed);
  return normalize(mix(vec3(0.0, 1.0, 0.0), ripN, ashfoxVec3(saturate(rain * 0.65 * filterFade))));
}

float ashfoxWetVerticalSheen(float wetMask, float upFacing, float viewFresnel, float gain) {
  float vertical = 1.0 - saturate(abs(upFacing));
  return wetMask * vertical * viewFresnel * gain;
}

float ashfoxWetShoreMask(float worldY, float localWaterY, float shoreProximity, float upFacing, float skyExposure, float dryCutoff) {
  if (shoreProximity <= 0.001 || skyExposure <= dryCutoff) {
    return 0.0;
  }
  float shoreH = worldY - localWaterY;
  if (shoreH < -0.05 || shoreH > 0.35) {
    return 0.0;
  }
  float heightFade = 1.0 - smoothstep(0.0, 0.35, max(shoreH, 0.0));
  float expFade = smoothstep(dryCutoff, 1.0, skyExposure);
  return saturate(shoreProximity) * heightFade * 0.85 * smoothstep(0.05, 0.45, upFacing) * expFade;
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
