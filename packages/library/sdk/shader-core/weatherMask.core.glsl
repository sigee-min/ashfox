float ashfoxWeatherMask(int kind, vec2 p, float age) {
  float mask = 1.0 - smoothstep(0.2, 1.0, length(p));
  if (kind == 0) {
    mask = (1.0 - smoothstep(0.15, 0.95, abs(p.x))) * (1.0 - smoothstep(0.35, 1.0, abs(p.y)));
  } else if (kind == 2) {
    float r = length(p * vec2(1.0, 1.35));
    float ring = (1.0 - smoothstep(0.62, 0.98, r)) * smoothstep(0.25, 0.58, r);
    float crown = 1.0 - smoothstep(0.15, 0.75, length(p - vec2(0.0,0.25)));
    mask = max(ring, crown * (1.0 - age) * 0.8);
  }
  return mask;
}

float ashfoxWeatherGain(float y) {
  return 0.9 + 0.1 * y;
}
