// @ashfox:generated-start camera
// Generated from packages/library/sdk/shader-core/camera.core.glsl (glsl); do not edit.
// Signed radius: foreground is negative, background positive. Lengths share one unit.
float ashfoxCircleOfConfusion(float depth, float focus, float focal, float fNumber, float pixelsPerMeter) {
  // Divide by the larger length first so either depth or focus can approach Float32 max.
  float lensDistance = max(focus - focal, 0.0001);
  float viewDistance = max(depth, 0.0001);
  float defocus = (depth - focus) / max(lensDistance, viewDistance);
  float diameter = focal * focal * defocus / min(lensDistance, viewDistance);
  return 0.5 * pixelsPerMeter * diameter / fNumber;
}

float ashfoxMeterWeight(vec2 uv, float centerWeighted) {
  vec2 offset = 2.0 * uv - 1.0;
  float center = max(0.0, 1.0 - dot(offset, offset));
  return mix(1.0, 0.25 + 0.75 * center * center, centerWeighted);
}

float ashfoxAdaptExposure(float previous, float target, float brighten, float darken, float dt) {
  return previous + clamp(target - previous, -darken * dt, brighten * dt);
}
// @ashfox:generated-end camera

uniform highp sampler2D tExposureMeter;
uniform highp sampler2D tPreviousEv;
uniform vec2 uEvRange;
uniform vec2 uEvSpeed;
uniform float uDelta;
uniform bool uHasHistory;

void main() {
  vec2 size = vec2(textureSize(tExposureMeter, 0));
  vec2 invSize = 1.0 / size;
  vec2 sum = vec2(0.0);
  // A filtered tap averages four partial sums. Truncated edge blocks use
  // one or two samples with the corresponding area instead.
  for (float y = 0.0; y < size.y; y += 2.0) {
    for (float x = 0.0; x < size.x; x += 2.0) {
      vec2 start = vec2(x, y);
      vec2 extent = min(vec2(2.0), size - start);
      vec2 uv = (start + 0.5 * extent) * invSize;
      sum += textureLod(tExposureMeter, uv, 0.0).rg * extent.x * extent.y;
    }
  }
  const float LOG_MIDDLE_GRAY = -2.47393119; // log2(0.18)
  // Correct one stop per four stops of scene contrast. Full normalization
  // would bring authored night scenes up to the same key as daylight.
  const float METER_RESPONSE = 0.25;
  float correction = METER_RESPONSE * (LOG_MIDDLE_GRAY - sum.x / sum.y);
  float target = clamp(correction, uEvRange.x, uEvRange.y);
  vec2 history = texelFetch(tPreviousEv, ivec2(0), 0).rg;
  float ev = uHasHistory
    ? ashfoxAdaptExposure(history.x + history.y, target, uEvSpeed.x, uEvSpeed.y, uDelta)
    : clamp(0.0, uEvRange.x, uEvRange.y);
  // Preserve sub-step precision across writes to the two half-float channels.
  float highPart = unpackHalf2x16(packHalf2x16(vec2(ev, 0.0))).x;
  gl_FragColor = vec4(highPart, ev - highPart, 0.0, 1.0);
}
