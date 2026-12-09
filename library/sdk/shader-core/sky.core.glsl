// Sky Mie phase and day/night cloud radiance shared by every engine sky; requires noise.
float ashfoxHgPhase(float cosTheta, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (4.0 * 3.1415926 * pow(max(1.0 + g2 - 2.0 * g * cosTheta, 0.001), 1.5));
}

// Two Cloud LUT taps (R=warped cumulus, G=sun-offset coarse, B=cirrus, A=puff detail) -> cloud rgb + coverage.
// Clouds darken toward the horizon/zenith night palette as horizon luminance falls.
vec4 ashfoxEvalCloudLayers(vec4 lut1, vec4 lut2, float cover, float sunDot, vec3 sunColor, vec3 horizon, vec3 zenith, float warmTopMix, float shadeMix) {
  float skyLum = saturate(dot(horizon, vec3(0.2126, 0.7152, 0.0722)) * 2.5);
  float cloudDay = smoothstep(0.08, 0.55, skyLum);
  vec3 dayTop = mix(vec3(1.0, 0.99, 0.97), sunColor * 1.06, warmTopMix) * (1.0 + pow(sunDot, 4.0) * 0.35);
  vec3 cloudTop = mix(mix(horizon * 1.45, zenith * 1.85, 0.45), dayTop, cloudDay);
  vec3 dayShade = mix(vec3(0.44, 0.54, 0.70), zenith, shadeMix) * 0.82;
  vec3 cloudShade = mix(zenith * 0.95, dayShade, cloudDay);
  float shape1 = lut1.r * 0.72 + lut1.a * 0.28;
  float thr1 = 0.65 - cover * 0.42;
  float c1 = smoothstep(thr1, thr1 + 0.12, shape1);
  float selfShadow = smoothstep(-0.14, 0.14, lut1.g - shape1);
  float underShade = smoothstep(0.36, 0.78, shape1);
  vec3 col1 = mix(cloudTop, cloudShade, clamp(selfShadow * 0.66 + underShade * 0.34, 0.0, 0.84));
  float shape2 = lut2.b * 0.65 + lut2.a * 0.35;
  float thr2 = 0.68 - cover * 0.38;
  float c2 = smoothstep(thr2, thr2 + 0.14, shape2) * 0.68;
  vec3 col2 = mix(cloudTop * 0.98, cloudShade * 1.08, smoothstep(0.42, 0.78, shape2));
  return vec4(mix(col2, col1, smoothstep(0.05, 0.55, c1)), max(c1, c2));
}
