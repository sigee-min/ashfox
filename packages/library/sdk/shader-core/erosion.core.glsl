// Sample a moving field at fixed sprite texel centres, independent of screen scale.
vec2 ashfoxFeature(vec2 p) {
  vec3 h = fract(p.xyx * vec3(0.1031, 0.1030, 0.0973));
  h += vec3(dot(h, h.yzx + vec3(33.33, 33.33, 33.33)));
  return fract((h.xx + h.yz) * h.zy);
}

float ashfoxCellDistance(vec2 p) {
  float nearest = 2.0;
  for (int y = 0; y < 3; y++) {
    for (int x = 0; x < 3; x++) {
      vec2 cell = floor(p) + vec2(float(x) - 1.0, float(y) - 1.0);
      vec2 delta = cell + ashfoxFeature(cell) - p;
      nearest = min(nearest, dot(delta, delta));
    }
  }
  return sqrt(nearest);
}

float ashfoxCorner(vec2 cell, vec2 offset) {
  vec2 g = ashfoxFeature(cell) * 2.0 - vec2(1.0, 1.0);
  float w = max(0.5 - dot(offset, offset), 0.0);
  return w * w * w * w * dot(g, offset);
}

float ashfoxSimplex(vec2 p) {
  vec2 cell = floor(p + vec2(0.3660254, 0.3660254) * (p.x + p.y));
  vec2 a = p - cell + vec2(0.21132487, 0.21132487) * (cell.x + cell.y);
  vec2 stepDir = vec2(0.0, 1.0);
  if (a.x > a.y) stepDir = vec2(1.0, 0.0);
  float n = ashfoxCorner(cell, a);
  n += ashfoxCorner(cell + stepDir, a - stepDir + vec2(0.21132487, 0.21132487));
  n += ashfoxCorner(cell + vec2(1.0, 1.0), a - vec2(0.57735027, 0.57735027));
  return 0.5 + 43.0 * n;
}

vec4 ashfoxErode(vec4 texel, vec2 uv, float age, vec3 controls, vec4 glow, vec4 axis, float facing) {
  vec2 seed = vec2(glow.w, axis.z);
  vec2 scroll = vec2(0.87, -1.63) * age;
  vec2 p = uv * 6.0 + scroll + ashfoxFeature(seed) * 93.0;
  vec2 d = uv - vec2(0.5, 0.5);
  float field = 0.0;
  if (controls.x == 1.0) {
    field = ashfoxCellDistance(p);
  } else {
    float n = ashfoxSimplex(p);
    field = n;
    if (controls.x == 3.0) field = 0.5 + dot(d, axis.xy) + (n - 0.5) * 0.32;
    if (controls.x == 4.0) field = 1.0 - length(d) * 1.55 + (n - 0.5) * 0.42;
  }
  float width = controls.z;
  float margin = clamp(field, 0.0, 1.0) - mix(-width, 1.0, age);
  float coverage = smoothstep(0.0, width, margin);
  float edge = 1.0 - smoothstep(width, 2.0 * width, margin);
  float rim = pow(clamp(1.0 - abs(facing), 0.0, 1.0), 5.0);
  return vec4(texel.rgb + glow.rgb * (2.5 * edge + 0.35 * rim), texel.a * coverage);
}

float ashfoxContact(float raw, float ndc, vec4 zw, float depth, float nearDepth) {
  float w = ndc * zw.y + zw.w;
  float fade = smoothstep(nearDepth, nearDepth + 0.06, depth);
  if (raw == 0.0 || abs(w) < 1e-8) return fade;
  float scene = -(ndc * zw.x + zw.z) / w;
  return fade * smoothstep(0.0, 0.085, scene - depth);
}
