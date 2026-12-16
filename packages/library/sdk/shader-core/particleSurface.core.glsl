vec3 ashfoxSplashNormal(float dx, float dz, float span) {
  return normalize(vec3(-dx, span, -dz));
}

float ashfoxDepthFade(float gap, float width) {
  if (width > 0.0) { return smoothstep(0.0, width, gap); }
  return step(0.0, gap);
}
