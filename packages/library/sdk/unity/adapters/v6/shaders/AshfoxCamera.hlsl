// @ashfox:generated-start camera
// Generated from packages/library/sdk/shader-core/camera.core.glsl (hlsl); do not edit.
// Signed radius: foreground is negative, background positive. Lengths share one unit.
float ashfoxCircleOfConfusion(float depth, float focus, float focal, float fNumber, float pixelsPerMeter) {
  // Divide out focus before multiplying by aperture or depth can overflow.
  float defocus = (depth - focus) / max(focus - focal, 0.0001);
  float diameter = focal * focal * defocus / max(depth, 0.0001) / fNumber;
  return 0.5 * pixelsPerMeter * diameter;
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
