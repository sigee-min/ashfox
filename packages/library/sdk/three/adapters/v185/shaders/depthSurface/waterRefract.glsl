// Shared Three.js WebGL2 water refraction & SSR handoff module (Look P2-C producer).
// Contract: pure sky gradient env-miss (no duplicate sun lobe), strict offscreen/foreground rejection,
// linear HDR output ready for single AgX composite in #3035.

bool ashfoxWaterUvInside(vec2 uv, float margin) {
  return uv.x > margin && uv.x < 1.0 - margin && uv.y > margin && uv.y < 1.0 - margin;
}

bool ashfoxWaterRefrDepthValid(float refrViewZ, float waterViewZ, float biasM) {
  return refrViewZ > 0.0 && refrViewZ < 1000000.0 && refrViewZ >= waterViewZ - biasM;
}

vec3 ashfoxWaterEnvMissOnly(vec3 dir, vec3 horizonColor, vec3 skyColor) {
  float h = clamp(dir.y, 0.0, 1.0);
  return mix(horizonColor, skyColor, pow(h, 0.55));
}

vec3 ashfoxWaterSsrComposite(
  vec3 body,
  vec3 envMiss,
  vec3 ssrRgb,
  float ssrConf,
  float fresnelWeight,
  vec3 sunSpec
) {
  vec3 refl = mix(envMiss, ssrRgb, clamp(ssrConf, 0.0, 1.0));
  return mix(body, refl, clamp(fresnelWeight, 0.0, 1.0)) + sunSpec;
}
