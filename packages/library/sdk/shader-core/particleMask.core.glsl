float ashfoxParticleMask(int spriteId, vec2 p, float h) {
  if (spriteId == ASHFOX_SPRITE_VOXEL_CUBE) return 1.0 - smoothstep(0.58, 0.95, max(abs(p.x), abs(p.y)));
  if (spriteId == ASHFOX_SPRITE_CROSS_CARD) {
    float wave = sin(p.y * 4.5 + h * 12.0) * 0.08;
    return 1.0 - smoothstep(0.42, 0.95, length(vec2((p.x + wave) * 1.45, p.y)));
  }
  if (spriteId == ASHFOX_SPRITE_SHARD) return 1.0 - smoothstep(0.28, 0.98, abs(p.x) * 2.1 + abs(p.y) * 0.85);
  vec2 q = p * 3.0 + h * 31.0;
  float lumps = sin(q.x * 1.7 + sin(q.y * 1.3)) * sin(q.y * 1.9 + sin(q.x * 1.1));
  return 1.0 - smoothstep(0.14, 1.0, length(p) + lumps * 0.15);
}

float ashfoxParticleGain(bool isAdditive, float emissive, float y) {
  return isAdditive ? max(emissive, 0.25) : 0.88 + 0.12 * y;
}
