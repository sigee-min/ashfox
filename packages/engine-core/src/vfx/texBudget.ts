import { LOOK_QUALITY_TIERS, type LookQualitySpec } from '../../../library/sdk/spec/look';
import { burstLayout } from './flipbook';
import type { VfxRecipe } from './contract';
import { planVfxRasterSize } from './textures';
import { effectAtlasBytes } from '../../../library/sdk/spec/vfx';
import { bakedParticleCount } from './particles';

export class VfxBudgetError extends RangeError {
  constructor(readonly actual: string) {
    super(`VFX resource budget: ${actual}.`);
  }
}

export const preflightVfxBudget = (
  { elements, emitters }: VfxRecipe,
  tier: LookQualitySpec = LOOK_QUALITY_TIERS.mobile,
): void => {
  const draws = elements.length + emitters.length;
  if (draws > tier.ambientDrawCallsMax)
    throw new VfxBudgetError(`drawCalls ${draws} exceeds max ${tier.ambientDrawCallsMax}`);
  let bytes = 0,
    particles = 0;
  for (const emitter of emitters) {
    const { side } = burstLayout(emitter);
    bytes += side * side * 4;
    particles += bakedParticleCount(emitter) * (1 + (emitter.secondary?.count ?? 0));
  }
  if (!Number.isSafeInteger(particles) || particles > tier.ambientParticlesMax)
    throw new VfxBudgetError(`particleCount ${particles} exceeds max ${tier.ambientParticlesMax}`);
  for (const el of elements) {
    const { width, height } = planVfxRasterSize(el.texture);
    bytes += width * height * 4;
  }
  const max = effectAtlasBytes(tier);
  if (bytes > max) throw new VfxBudgetError(`textureBytes ${bytes} exceeds max ${max}`);
};

/** Packet rows are RGBA32F. Charge the final partial row at its full upload width. */
export function keyLayout(texels: number) {
  const rows = Math.ceil(texels / 1024);
  const width = Math.ceil(texels / rows);
  return { width, bytes: rows * width * 16 };
}

export function checkKeyBytes(bytes: number) {
  const max = effectAtlasBytes(LOOK_QUALITY_TIERS.mobile);
  if (bytes > max) throw new VfxBudgetError(`keyBytes ${bytes} exceeds max ${max}`);
}
