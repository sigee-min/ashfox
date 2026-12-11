// Pure stateless ambient particle simulation kernels; requires noise.
vec4 ashfoxParticleHash4(float emitterSeed, float instanceId, float cycle) {
  vec2 base = vec2(
    emitterSeed * 13.71 + cycle * 3.17,
    instanceId * 0.61803399 + emitterSeed * 5.23
  );
  float h0 = ashfoxHash21(base);
  float h1 = ashfoxHash21(base + vec2(19.31, 7.13));
  float h2 = ashfoxHash21(base + vec2(37.73, 23.41));
  float h3 = ashfoxHash21(base + vec2(61.19, 43.87));
  return vec4(h0, h1, h2, h3);
}

// Stateless lifetime phase: returns (phase01, ageSeconds, cycleIndex).
vec3 ashfoxParticlePhase(float time, float lifetime, float phaseSeed) {
  float safeLife = max(lifetime, 0.05);
  float raw = time / safeLife + phaseSeed;
  float cycle = floor(raw);
  float phase = fract(raw);
  return vec3(phase, phase * safeLife, cycle);
}

// Closed-form displacement under buoyancy, linear drag, initial velocity, and wind advection.
vec3 ashfoxParticleIntegrate(vec3 initVel, vec3 windVel, float buoyancy, float drag, float age) {
  float t = max(age, 0.0);
  float k = max(drag, 0.0);
  float x = k * t;
  float d1 = t * (1.0 - 0.5 * x + x * x * 0.1666667);
  float d2 = t * t * (0.5 - x * 0.1666667 + x * x * 0.0416667);
  if (x > 0.001) {
    float decay = 1.0 - exp(-x);
    d1 = decay / k;
    d2 = (x - decay) / (k * k);
  }
  vec3 velDisp = initVel * d1 + windVel * max(t - d1, 0.0);
  return velDisp + vec3(0.0, buoyancy * d2, 0.0);
}

// Divergence-free curl turbulence offset sampled from pure value noise.
vec3 ashfoxParticleCurl(vec3 pos, float time, float curlFreq, float curlStrength, float age) {
  if (curlStrength <= 0.0 || age <= 0.0) {
    return ashfoxVec3(0.0);
  }
  float eps = 0.25;
  vec3 p = pos * curlFreq + vec3(time * 0.31, time * 0.19, time * 0.27);
  float nXyP = ashfoxValueNoise(p.xy + vec2(0.0, eps));
  float nXyM = ashfoxValueNoise(p.xy - vec2(0.0, eps));
  float nXzP = ashfoxValueNoise(p.xz + vec2(eps, 0.0));
  float nXzM = ashfoxValueNoise(p.xz - vec2(eps, 0.0));
  float nYzP = ashfoxValueNoise(p.yz + vec2(0.0, eps));
  float nYzM = ashfoxValueNoise(p.yz - vec2(0.0, eps));
  float inv2e = 0.5 / eps;
  vec3 curl = vec3(
    (nYzP - nYzM) - (nXzP - nXzM),
    (nXzP - nXzM) - (nXyP - nXyM),
    (nXyP - nXyM) - (nYzP - nYzM)
  ) * inv2e;
  float env = saturate(age * 0.85);
  return curl * (curlStrength * env);
}

// Linear size interpolation over normalized particle life.
float ashfoxParticleSize(float sizeStart, float sizeEnd, float phase) {
  float p = saturate(phase);
  return max(mix(sizeStart, sizeEnd, p), 0.0);
}

// Linear colour and smooth birth/death alpha envelope over normalized particle life.
vec4 ashfoxParticleColor(
  vec3 colorStart,
  vec3 colorEnd,
  float alphaStart,
  float alphaEnd,
  float phase
) {
  float p = saturate(phase);
  float fadeIn = smoothstep(0.0, 0.1, p);
  float fadeOut = 1.0 - smoothstep(0.85, 1.0, p);
  vec3 rgb = mix(colorStart, colorEnd, p);
  float alpha = saturate(mix(alphaStart, alphaEnd, p) * fadeIn * fadeOut);
  return vec4(rgb, alpha);
}
