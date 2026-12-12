uniform highp sampler2D tNearField;
uniform highp sampler2D tFarField;
uniform vec2 uDiscScale;
uniform float uMaxRadius;
uniform vec3 uDisc[ASHFOX_DOF_TAPS];
varying vec2 vUv;
layout(location = 0) out vec4 nearBlur;
layout(location = 1) out vec4 farBlur;

void main() {
  vec4 nearCenter = texture2D(tNearField, vUv);
  vec4 farCenter = texture2D(tFarField, vUv);
  vec4 nearSum = nearCenter;
  vec4 farSum = farCenter;
  float nearCoverage = min(nearCenter.a, 1.0);
  for (int i = 0; i < ASHFOX_DOF_TAPS; i++) {
    vec3 sampleDisc = uDisc[i];
    // Foreground samples scatter if their own blur disc covers this pixel.
    vec4 foreground = texture2D(tNearField, vUv + sampleDisc.xy * uDiscScale);
    float nearWeight = clamp((foreground.a - sampleDisc.z) * uMaxRadius + 0.5, 0.0, 1.0);
    nearSum += foreground * nearWeight;
    nearCoverage += nearWeight * min(foreground.a, 1.0);

    // Restrict the far gather to the centre's CoC and reject sharper occluders.
    vec4 background = texture2D(tFarField, vUv + sampleDisc.xy * uDiscScale * farCenter.a);
    float farWeight = smoothstep(0.0, max(farCenter.a, 0.0001), background.a);
    farSum += background * farWeight;
  }
  float coverage = clamp(nearCoverage * 4.0 / float(ASHFOX_DOF_TAPS + 1), 0.0, 1.0);
  nearBlur = vec4(nearSum.rgb * coverage / max(nearSum.a, 0.0001), coverage);
  farBlur = vec4(farSum.rgb / max(farSum.a, 0.0001), min(farSum.a, 1.0));
}
