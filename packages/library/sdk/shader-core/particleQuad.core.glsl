vec3 ashfoxParticleSpawn(vec4 emitter, vec3 extent, vec4 h) {
  if (ashfoxParticlePoint(emitter.w)) {
    float angle = h.x * 6.28318530718;
    float radius = sqrt(h.y) * extent.x * 0.5;
    return emitter.xyz + vec3(cos(angle) * radius, (h.z - 0.5) * extent.y * 0.2, sin(angle) * radius);
  }
  float height = int(emitter.w) == ASHFOX_EMITTER_SURFACE ? min(extent.y, 0.35) : extent.y;
  return emitter.xyz + h.xyz * vec3(extent.x, height, extent.z);
}

vec3 ashfoxParticleVelocity(vec2 speeds, vec4 h) {
  float spread = speeds.y * (0.35 + 0.65 * h.x);
  float angle = h.w * 6.28318530718;
  return vec3(cos(angle) * spread, speeds.x * (0.75 + 0.5 * h.y), sin(angle) * spread);
}

float ashfoxParticleExtent(float size, float shape, float radius, float seed) {
  float jittered = size * (0.8 + 0.4 * seed);
  return ashfoxParticlePoint(shape) ? jittered * clamp(radius / 0.5, 1.0, 1.8) : jittered;
}

vec2 ashfoxParticleCorner(vec2 quad, int spriteId, vec4 h, float phase) {
  float turn = h.w * 6.28318530718 + phase * (h.z - 0.5) * 3.5;
  vec2 localQuad = quad;
  if (spriteId == ASHFOX_SPRITE_SHARD) {
    turn = (h.z - 0.5) * 0.25;
    localQuad *= vec2(0.45, 1.35);
  }
  float c = cos(turn);
  float s = sin(turn);
  return vec2(c * localQuad.x - s * localQuad.y, s * localQuad.x + c * localQuad.y);
}
