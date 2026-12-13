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

uniform highp sampler2D tQuarterBloom;
uniform highp vec2 uMeterSize;
uniform float uCenterWeighted;

void main() {
  highp vec2 start = floor(gl_FragCoord.xy) * float(ASHFOX_METER_TILE);
  highp vec2 invSize = 1.0 / uMeterSize;
  vec2 extent = min(vec2(float(ASHFOX_METER_TILE)), uMeterSize - start);
  vec2 sum = vec2(0.0);
  for (int y = 0; y < ASHFOX_METER_TILE; y++) {
    for (int x = 0; x < ASHFOX_METER_TILE; x++) {
      float mask = (1.0 - step(extent.x, float(x))) * (1.0 - step(extent.y, float(y)));
      highp vec2 uv = (start + vec2(x, y) + 0.5) * invSize;
      float weight = mask * ashfoxMeterWeight(uv, uCenterWeighted);
      sum += vec2(textureLod(tQuarterBloom, uv, 0.0).a * weight, weight);
    }
  }
  gl_FragColor = vec4(sum, 0.0, 1.0);
}
