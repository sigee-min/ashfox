// @ashfox:generated-start ssr
// Generated from packages/library/sdk/shader-core/ssr.core.glsl (glsl); do not edit.
float ashfoxSsrReceiverWeight(float roughness, float upFacing) {
  return (1.0 - smoothstep(0.08, 0.48, roughness)) * smoothstep(0.0, 0.65, upFacing);
}

float ashfoxSsrFresnel(float cosine) {
  float f = 1.0 - clamp(cosine, 0.0, 1.0);
  return 0.04 + 0.96 * f * f * f * f * f;
}

// Parametric distance to the next projected cell boundary, including a subpixel nudge.
float ashfoxSsrStep(vec2 pixel, vec2 perPixel, vec2 forward, float cellSize) {
  vec2 boundary = (floor(pixel / cellSize) + forward) * cellSize;
  vec2 distanceToEdge = (abs(boundary - pixel) + 0.001 * cellSize) * perPixel;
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
