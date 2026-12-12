import type { WorldProduct } from '../../../../compiler/world/contract';
import { computeWorldBaseStep } from '../../../../project/world/limits';
import { lodColumnCentre, lodColumnHeight } from './worldColumns';

/** Block layers the wall on the outer edge of the world reaches below its column top. */
const WORLD_RIM_DEPTH = 4;

export const worldRimBottom = (hf: WorldProduct['heightfield'], columnTop: number): number =>
  Math.min(columnTop - WORLD_RIM_DEPTH, hf.heightMin - 4, hf.seaLevel - 24, hf.oceanFloor - 4);

/** Nominal block size of every exported chunk LOD, finest first: the base step doubled per level. */
export const chunkLodBlockSizes = (hf: WorldProduct['heightfield']): readonly number[] => {
  const base = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  return [base, base * 2, base * 4];
};

/**
 * Real mesh step of every exported chunk LOD, finest first: the nominal block size fitted to a
 * whole number of columns per chunk exactly as `buildVoxelRegionMesh` does.
 */
export const chunkLodSteps = (hf: WorldProduct['heightfield']): readonly number[] =>
  chunkLodBlockSizes(hf).map((step) => hf.chunkSize / Math.max(1, Math.round(hf.chunkSize / step)));

/**
 * Min-wall rule for a region-border wall: its bottom is the lowest top that any LOD of the
 * neighbouring chunk shows along the wall, so whichever LOD the neighbour streams in, the band
 * between the two tops is always closed by this wall or the neighbour's. Coarse LODs are a
 * ceil-max pyramid over the LOD0 blocks (`worldPyramid.ts`), so no LOD of the neighbour is ever
 * below its LOD0 top: the lowest top is the lowest LOD0 column the wall faces, read through the
 * same column code and column grid the neighbour meshes LOD0 with. Beyond the world edge there is
 * no neighbour: the wall closes the rim `WORLD_RIM_DEPTH` layers below `columnTop`.
 */
export const borderWallBottom = (
  hf: WorldProduct['heightfield'],
  lod0Step: number,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixed: number,
  alongLo: number,
  alongHi: number,
  columnTop: number,
): number => {
  const half = hf.size * 0.5;
  const eps = 1e-6;
  if (sign > 0 ? fixed >= half - eps : fixed <= -half + eps) {
    return worldRimBottom(hf, columnTop);
  }
  const across = fixed + sign * lod0Step * 0.5;
  const first = lodColumnCentre(hf, alongLo + eps, lod0Step);
  const last = lodColumnCentre(hf, alongHi - eps, lod0Step);
  let bottom = Infinity;
  for (let along = first; along <= last + eps; along += lod0Step) {
    const h =
      axis === 'x'
        ? lodColumnHeight(hf, across, along, lod0Step)
        : lodColumnHeight(hf, along, across, lod0Step);
    if (h < bottom) bottom = h;
  }
  return bottom;
};

export const TERRAIN_SKIRT_INSET = 1 / 64;
