// Live caustics for Godot and Unity until the Water Optics v2 runtime bindings land.
float ashfoxWaterCaustics(vec2 worldXZ, float time, float strength, float depthMeters) {
  vec2 p = worldXZ * 0.35;
  float w1 = sin(p.x * 3.1 + time * 1.3) * cos(p.y * 2.7 - time * 0.9);
  float w2 = sin((p.x + p.y) * 4.3 - time * 1.7);
  float c = pow(saturate(0.5 + 0.25 * (w1 + w2)), 6.0);
  return c * strength * exp(-0.35 * max(depthMeters, 0.0));
}
