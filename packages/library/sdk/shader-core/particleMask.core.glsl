vec2 ashfoxParticleUv(int spriteId, vec2 p) {
  return (vec2(0.5) + p * 0.46875 + vec2(0.0, float(spriteId))) * vec2(1.0, 0.25);
}

float ashfoxParticleGain(bool isAdditive, float emissive, float y) {
  return isAdditive ? max(emissive, 0.25) : 0.88 + 0.12 * y + emissive;
}
