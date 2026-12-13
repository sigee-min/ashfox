// @ashfox:generated-start camera
// Generated from packages/library/sdk/shader-core/camera.core.glsl (hlsl); do not edit.
// Signed radius: foreground is negative, background positive. Lengths share one unit.
float ashfoxCircleOfConfusion(float depth, float focus, float focal, float fNumber, float pixelsPerMeter) {
  // Divide by the larger length first so either depth or focus can approach Float32 max.
  float lensDistance = max(focus - focal, 0.0001);
  float viewDistance = max(depth, 0.0001);
  float defocus = (depth - focus) / max(lensDistance, viewDistance);
  float diameter = focal * focal * defocus / min(lensDistance, viewDistance);
  return 0.5 * pixelsPerMeter * diameter / fNumber;
}

float ashfoxMeterWeight(float2 uv, float centerWeighted) {
  float2 offset = 2.0 * uv - 1.0;
  float center = max(0.0, 1.0 - dot(offset, offset));
  return lerp(1.0, 0.25 + 0.75 * center * center, centerWeighted);
}

float ashfoxAdaptExposure(float previous, float target, float brighten, float darken, float dt) {
  return previous + clamp(target - previous, -darken * dt, brighten * dt);
}
// @ashfox:generated-end camera
