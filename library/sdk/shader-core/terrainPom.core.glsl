// Terrain macro variation: vertex-hoisted 24m/96m value noise shared by every terrain-array path.
float ashfoxCellHash(vec2 c) {
  return fract(sin(dot(c, vec2(127.1, 311.7))) * 43758.5453123);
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

float ashfoxMacroValue(vec3 worldPos, vec2 macroScales) {
  float m24 = ashfoxSmoothNoise(worldPos.xz / max(macroScales.x, 1.0) + worldPos.y * 0.015) * 2.0 - 1.0;
  float m96 = ashfoxSmoothNoise(worldPos.xz / max(macroScales.y, 1.0) + vec2(17.3, 9.1)) * 2.0 - 1.0;
  return clamp(0.65 * m24 + 0.35 * m96, -1.0, 1.0);
}
