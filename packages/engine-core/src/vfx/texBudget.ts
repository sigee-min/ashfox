import { vfxGlbBudgetFailure } from './audit';
import { DEFAULT_VFX_BUDGET, type VfxBudget, type VfxElementSpec } from './contract';
import { planDissolveAtlas } from './dissolve';
import { planVfxRasterSize } from './textures';

/** Estimated GLB texture bytes for one element's delivered RGBA raster or dissolve atlas. */
export const vfxTextureBytes = (width: number, height: number, isAtlas: boolean): number =>
  Math.round(width * height * 4 * (isAtlas ? 0.22 : 0.3));

/** The single estimated-GLB formula, shared by compiled stats and the pre-bake preflight. */
export const estimateVfxGlbBytes = (
  meshBytes: number,
  textureBytes: number,
  animBytes: number,
): number => 512 + meshBytes + textureBytes + animBytes;

const plannedTextureBytes = (el: VfxElementSpec): number => {
  const raster = planVfxRasterSize(el.texture);
  if (!el.dissolve) return vfxTextureBytes(raster.width, raster.height, false);
  const atlas = planDissolveAtlas(raster.width, raster.height, el.dissolve.frames);
  return vfxTextureBytes(atlas.atlasWidth, atlas.atlasHeight, true);
};

/**
 * Reject recipes whose texture contribution alone already exceeds the estimated-GLB budget,
 * using only planned dimensions so no raster or dissolve atlas is allocated. Returns the
 * audit's budget failure message, or `undefined` when the texture floor fits the budget.
 */
export const preflightVfxTextureBudget = (
  elements: readonly VfxElementSpec[],
  budget: VfxBudget = DEFAULT_VFX_BUDGET,
): string | undefined => {
  let textureBytes = 0;
  for (const el of elements) textureBytes += plannedTextureBytes(el);
  return vfxGlbBudgetFailure(estimateVfxGlbBytes(0, textureBytes, 0), budget);
};
