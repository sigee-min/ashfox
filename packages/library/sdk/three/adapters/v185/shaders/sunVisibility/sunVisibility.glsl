// Pure GLSL kernel for #3048 light shafts: single-scattering phase and bilateral depth-rejecting upsample.
// Pure engine-neutral subset: math kernels only, no I/O declarations or preprocessor directives.

float ashfoxSunVisHgPhase(float cosTheta, float g) {
  float c = clamp(cosTheta, -1.0, 1.0);
  float gg = clamp(g, -0.95, 0.95);
  float g2 = gg * gg;
  return (1.0 - g2) / (12.566370614359172 * pow(max(1.0 + g2 - 2.0 * gg * c, 0.0001), 1.5));
}

float ashfoxSunVisBilateralWeight(float centerDepthM, float sampleDepthM, float sigmaM) {
  float diff = abs(sampleDepthM - centerDepthM);
  float s = max(sigmaM, 0.0001);
  float r = diff / s;
  return exp(-r * r * 0.5);
}
