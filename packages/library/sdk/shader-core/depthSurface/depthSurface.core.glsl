// Pure canonical math reference for Look P2-C (depth-writing POM, micro-bevel, water refraction).
// No engine I/O (uniform/varying/sampler/texture/preprocessor).
// Active engine kernels live in terrainPom.core.glsl (spliced by sdkParity) and the water shaders.

float ashfoxDsPomEffectiveSteps(float baseSteps) {
  if (baseSteps <= 0.0) return 0.0;
  if (baseSteps <= 6.0) return 12.0;
  if (baseSteps <= 8.0) return 20.0;
  return 32.0;
}

float ashfoxDsPomDepthOffsetM(float hitNorm, float depthM, float nDotV) {
  float h = clamp(hitNorm, 0.0, 1.0);
  float d = max(depthM, 0.0);
  if (h <= 0.0 || d <= 0.0) return 0.0;
  float raw = h * d / max(nDotV, 0.15);
  return min(raw, min(d * 4.0, 0.25));
}

float ashfoxDsPomProjectedDepth(float viewZ, float deltaRayM, float p22, float p32, int reversedDepth, int isOrtho) {
  float zNew = max(viewZ, 0.001) + max(deltaRayM, 0.0);
  float clipZ = p22 * (-zNew) + p32;
  float clipW = isOrtho != 0 ? 1.0 : zNew;
  float ndcZ = clipZ / clipW;
  return clamp(reversedDepth == 0 ? ndcZ * 0.5 + 0.5 : ndcZ, 0.0, 1.0);
}

bool ashfoxDsWaterUvValid(vec2 uv, float margin) {
  return uv.x > margin && uv.x < 1.0 - margin && uv.y > margin && uv.y < 1.0 - margin;
}

bool ashfoxDsWaterDepthValid(float viewDepthM, float waterViewZ, float biasM) {
  return viewDepthM > 0.0 && viewDepthM < 1000000.0 && viewDepthM >= waterViewZ - biasM;
}

vec3 ashfoxDsWaterEnvMiss(vec3 dir, vec3 horizonColor, vec3 skyColor) {
  float h = clamp(dir.y, 0.0, 1.0);
  return mix(horizonColor, skyColor, pow(h, 0.55));
}

vec3 ashfoxDsWaterCompositeOnce(vec3 body, vec3 envMiss, vec3 ssrRgb, float ssrConf, float fresnelWeight, vec3 sunSpec) {
  vec3 refl = mix(envMiss, ssrRgb, clamp(ssrConf, 0.0, 1.0));
  return mix(body, refl, clamp(fresnelWeight, 0.0, 1.0)) + sunSpec;
}
