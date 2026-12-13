float ashfoxVolumeHaloIntegral(vec3 toLight, vec3 ray, float len, float radius) {
  float abscissa = dot(ray, toLight);
  float b2 = max(0.0, dot(toLight, toLight) - abscissa * abscissa);
  float r2 = radius * radius;
  if (b2 >= r2) { return 0.0; }
  float extent = sqrt(r2 - b2);
  float start = max(0.0, abscissa - extent);
  float end = min(len, abscissa + extent);
  if (start >= end) { return 0.0; }
  // Integrate the softened inverse-square field, subtracting its value at range.
  float core2 = max(0.04, r2 * 0.0025);
  float invB = inversesqrt(b2 + core2);
  float integral = (atan((end - abscissa) * invB) - atan((start - abscissa) * invB)) * invB;
  return max(0.0, integral - (end - start) / (r2 + core2));
}

// One height-fog march step. Return scattered energy and remaining transmission.
vec2 ashfoxVolumeStep(float maxTau, float logDensity, float transmission, float visibility) {
  float tau = maxTau * exp2(min(0.0, logDensity));
  float opacity = tau / (1.0 + 0.5 * tau);
  return vec2(transmission * opacity * visibility, transmission * (1.0 - opacity));
}

float ashfoxVolumePhase(float g, float alignment) {
  float phaseBase = 1.0 + g * g - 2.0 * g * alignment;
  return (1.0 - g * g) * inversesqrt(phaseBase) / (12.566371 * phaseBase);
}
