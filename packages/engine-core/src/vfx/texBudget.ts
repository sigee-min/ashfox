import { LOOK_QUALITY_TIERS, type LookQualitySpec } from '../../../library/sdk/spec/look';
import type { VfxElementSpec } from './contract';
import { planDissolveAtlas } from './dissolve';
import { planVfxRasterSize } from './textures';

// The same allocation as the world emitter table (eight RGBA32F texels per row).
export const effectAtlasBytes = (tier: LookQualitySpec) => tier.ambientParticlesMax * 8 * 16;
export const preflightVfxTextureBudget = (
  elements: readonly VfxElementSpec[],
  tier: LookQualitySpec = LOOK_QUALITY_TIERS.mobile,
): string | undefined => {
  let bytes = 0;
  for (const el of elements) {
    const { width, height } = planVfxRasterSize(el.texture);
    const atlas = el.dissolve && planDissolveAtlas(width, height, el.dissolve.frames);
    bytes += atlas ? atlas.atlasWidth * atlas.atlasHeight * 4 : width * height * 4;
  }
  const max = effectAtlasBytes(tier);
  return bytes > max ? `textureBytes ${bytes} exceeds max ${max}` : undefined;
};
