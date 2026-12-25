import { LOOK_QUALITY_TIERS, type LookQualitySpec } from '../../../library/sdk/spec/look';
import { SPRITE_SIZE } from '../../../library/sdk/spec/vfx';
import type { VfxRecipe } from './contract';
import { planDissolveAtlas } from './dissolve';
import { planVfxRasterSize } from './textures';

// The same allocation as the world emitter table (eight RGBA32F texels per row).
export const effectAtlasBytes = (tier: LookQualitySpec) => tier.ambientParticlesMax * 8 * 16;
export const burstSpriteBytes = SPRITE_SIZE * SPRITE_SIZE * 4;

export class VfxTextureBudgetError extends RangeError {
  constructor(readonly actual: string) {
    super(`VFX texture budget: ${actual}.`);
  }
}

export const preflightVfxTextureBudget = (
  { elements, emitters }: VfxRecipe,
  tier: LookQualitySpec = LOOK_QUALITY_TIERS.mobile,
): void => {
  let bytes = emitters.length * burstSpriteBytes;
  for (const el of elements) {
    const { width, height } = planVfxRasterSize(el.texture);
    const atlas = el.dissolve && planDissolveAtlas(width, height, el.dissolve.frames);
    bytes += atlas ? atlas.atlasWidth * atlas.atlasHeight * 4 : width * height * 4;
  }
  const max = effectAtlasBytes(tier);
  if (bytes > max) throw new VfxTextureBudgetError(`textureBytes ${bytes} exceeds max ${max}`);
};
