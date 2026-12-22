// Luminance-dependent display-linear film grade (saturation, shadow fade, highlight fade).
vec3 ashfoxFilmGrade(vec3 colorLinear, float saturation, float shadowFade, float highlightFade) {
  vec3 c = max(colorLinear, ashfoxVec3(0.0));
  float sat = clamp(saturation, 0.0, 2.0);
  float shFade = clamp(shadowFade, 0.0, 1.0);
  float hiFade = clamp(highlightFade, 0.0, 1.0);
  if (sat == 1.0 && shFade == 0.0 && hiFade == 0.0) {
    return c;
  }
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  float shadowMask = 1.0 - smoothstep(0.015, 0.20, lum);
  float hiMask = smoothstep(0.50, 0.94, lum);
  sat *= mix(1.0, 1.0 - shFade * 0.85, shadowMask);
  sat *= mix(1.0, 1.0 - hiFade * 0.78, hiMask);
  return max(mix(ashfoxVec3(lum), c, sat), ashfoxVec3(0.0));
}
