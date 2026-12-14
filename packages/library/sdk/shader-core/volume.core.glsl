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

float ashfoxVolumeSolidAngle() {
  return 12.566371;
}

float ashfoxVolumePhase(float g, float alignment) {
  float phaseBase = 1.0 + g * g - 2.0 * g * alignment;
  return (1.0 - g * g) * inversesqrt(phaseBase) / (ashfoxVolumeSolidAngle() * phaseBase);
}

float ashfoxVolumeJitter(ivec2 pixel, float phase) {
  int rank = ranks[(pixel.y % 8) * 8 + pixel.x % 8];
  float noise = float(rank * 4 + 2) / 255.0;
  return 0.08 + 0.84 * noise + 0.12 * (fract(noise + phase) - 0.5);
}

float ashfoxVolumeHaloWeight(float integral, float density, vec3 offset) {
  return integral * density * exp(-density * length(offset));
}

// Above ten density halvings less than 1/1024 of the ground density remains.
float ashfoxVolumeClipFog(inout vec3 p, vec3 ray, float len, vec4 height, float falloff) {
  float cutoff = 6.931472;
  float h = dot(height, vec4(p, 1.0)) * falloff;
  float slope = dot(height.xyz, ray) * falloff;
  float endHeight = h + slope * len;
  if (min(h, endHeight) >= cutoff) { return 0.0; }
  if (max(h, endHeight) <= cutoff) { return len; }
  float crossing = (cutoff - h) / slope;
  if (slope > 0.0) { return crossing; }
  p += ray * crossing;
  return len - crossing;
}

// Initial log2 density and step, plus the capped optical depth per step.
vec3 ashfoxVolumeProfile(vec3 p, vec3 delta, vec4 height, float falloff, float opticalDepth) {
  float scale = -1.442695 * falloff;
  vec2 profile = vec2(dot(height, vec4(p, 1.0)), dot(height.xyz, delta)) * scale;
  return vec3(profile, min(opticalDepth, 2.0));
}
