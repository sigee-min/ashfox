// Shared Three.js WebGL2 water refraction UV & foreground-leak validation.

bool ashfoxWaterUvInside(vec2 uv, float margin) {
  return uv.x > margin && uv.x < 1.0 - margin && uv.y > margin && uv.y < 1.0 - margin;
}

bool ashfoxWaterRefrDepthValid(float refrViewZ, float waterViewZ, float biasM) {
  return refrViewZ > 0.0 && refrViewZ < 1000000.0 && refrViewZ >= waterViewZ - biasM;
}
