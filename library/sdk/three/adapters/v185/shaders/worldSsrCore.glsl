// @ashfox:generated-start ssr
// Generated from library/sdk/shader-core/ssr.core.glsl (glsl); do not edit.
float ashfoxSsrReceiverWeight(float roughness, float upFacing) {
  return (1.0 - smoothstep(0.08, 0.48, roughness)) * smoothstep(0.0, 0.65, upFacing);
}

float ashfoxSsrFresnel(float cosine) {
  float f = 1.0 - clamp(cosine, 0.0, 1.0);
  return 0.04 + 0.96 * f * f * f * f * f;
}

// Parametric distance to the next projected cell boundary, including a subpixel nudge.
float ashfoxSsrStep(vec2 uv, vec2 delta, vec2 dimensions) {
  vec2 cell = uv * dimensions;
  vec2 boundary = floor(cell) + step(vec2(0.0), delta);
  vec2 distanceToEdge = (abs(boundary - cell) + 0.001) / max(abs(delta * dimensions), vec2(0.000001));
  return min(distanceToEdge.x, distanceToEdge.y);
}

vec2 ashfoxSsrRefine(vec2 interval, float difference) {
  float mid = (interval.x + interval.y) * 0.5;
  return difference >= 0.0 ? vec2(interval.x, mid) : vec2(mid, interval.y);
}

float ashfoxSsrThickness(float depth) {
  return max(0.08, depth * 0.012);
}

float ashfoxSsrConfidence(vec2 uv, float dz, float depth, float facing) {
  vec2 edge = min(uv, 1.0 - uv);
  float thickness = ashfoxSsrThickness(depth);
  return smoothstep(0.0, 0.16, min(edge.x, edge.y))
    * (1.0 - smoothstep(0.0, thickness, abs(dz)))
    * smoothstep(0.0, 0.25, facing);
}
// @ashfox:generated-end ssr
