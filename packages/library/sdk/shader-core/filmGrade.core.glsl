// Luminance-dependent display-linear film grade (contrast, saturation, shadow and highlight fade).
// Contrast is a quartic toe on the square-root encoding, mirrored about linear 0.25: its slope is
// the contrast value at the pivot and 1 at black and white, so both ends and dim night light keep
// detail. A color that would leave the gamut moves toward the neutral of its new luminance.
vec3 ashfoxFilmGrade(vec3 colorLinear, float saturation, float shadowFade, float highlightFade, float contrast) {
  vec3 c = max(colorLinear, ashfoxVec3(0.0));
  float sat = clamp(saturation, 0.0, 2.0);
  float shFade = clamp(shadowFade, 0.0, 1.0);
  float hiFade = clamp(highlightFade, 0.0, 1.0);
  float k = clamp(contrast, 0.5, 2.0);
  if (sat == 1.0 && shFade == 0.0 && hiFade == 0.0 && k == 1.0) {
    return c;
  }
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  if (k != 1.0) {
    float encoded = sqrt(min(lum, 1.0));
    float t = 2.0 * min(encoded, 1.0 - encoded);
    t = 0.5 * (t + (k - 1.0) * t * t * t * (t - 1.0));
    if (encoded > 0.5) {
      t = 1.0 - t;
    }
    float toned = t * t;
    c = c * (toned / max(lum, 0.000001));
    float peak = max(c.r, max(c.g, c.b));
    if (peak > 1.0) {
      c = mix(ashfoxVec3(toned), c, (1.0 - toned) / (peak - toned));
    }
    lum = toned;
  }
  float shadowMask = 1.0 - smoothstep(0.015, 0.20, lum);
  float hiMask = smoothstep(0.50, 0.94, lum);
  sat *= mix(1.0, 1.0 - shFade * 0.85, shadowMask);
  sat *= mix(1.0, 1.0 - hiFade * 0.78, hiMask);
  return max(mix(ashfoxVec3(lum), c, sat), ashfoxVec3(0.0));
}
