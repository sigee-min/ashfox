// Terrain macro variation helpers shared by POM and non-POM terrain paths.
float ashfoxCellHash(vec2 cell) {
  return fract(sin(dot(cell, vec2(127.1, 311.7))) * 43758.5453);
}

float ashfoxSmoothNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = ashfoxCellHash(i);
  float b = ashfoxCellHash(i + vec2(1.0, 0.0));
  float c = ashfoxCellHash(i + vec2(0.0, 1.0));
  float d = ashfoxCellHash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

vec3 ashfoxMacroVariation(vec3 albedo, vec2 worldXZ, float strength) {
  float n = ashfoxSmoothNoise(worldXZ * 0.045) * 0.65 + ashfoxSmoothNoise(worldXZ * 0.17) * 0.35;
  return albedo * (1.0 + (n - 0.5) * 2.0 * strength);
}

float ashfoxMacroHeightBias(vec2 worldXZ, float scale) {
  return ashfoxSmoothNoise(worldXZ * scale) - 0.5;
}
