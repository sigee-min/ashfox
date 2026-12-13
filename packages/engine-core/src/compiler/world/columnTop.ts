import type { WorldHeightfield } from './contract';
import { sampleGridBilinear } from './noise';
import { hasStandingWater } from './waterSurface';
export type ColumnTerrain = Pick<
  WorldHeightfield,
  'size' | 'gridSize' | 'heights' | 'waterLevel' | 'seaLevel' | 'cellSize'
>;
const clampGridCoord = (val: number, maxGrid: number): number =>
  val < 0 ? 0 : val > maxGrid ? maxGrid : val;

/** Nearest heightfield cell of world (wx, wz): the cell a voxel column centred there reads. */
export const columnGridIndex = (hf: ColumnTerrain, wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const invCell = 1 / hf.cellSize;
  const maxGrid = hf.gridSize - 1;
  const gx = clampGridCoord(Math.round((wx + half) * invCell), maxGrid);
  const gz = clampGridCoord(Math.round((wz + half) * invCell), maxGrid);
  return gz * hf.gridSize + gx;
};

const maxWetNeighborLevel = (hf: ColumnTerrain, idx: number, wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const cellSize = hf.size / (hf.gridSize - 1);
  const gx = Math.max(0, Math.min(hf.gridSize - 1.0001, (wx + half) / cellSize));
  const gz = Math.max(0, Math.min(hf.gridSize - 1.0001, (wz + half) / cellSize));
  const [x0, z0] = [Math.floor(gx), Math.floor(gz)];
  let maxWater = -Infinity;
  const check = (ci: number) => {
    const wl = hf.waterLevel[ci]!;
    if (hasStandingWater(wl, Math.round(hf.heights[ci]!)) && wl > maxWater) maxWater = wl;
  };
  for (const dz of [0, 1]) {
    const row = (z0 + dz) * hf.gridSize;
    for (const dx of [0, 1]) check(row + x0 + dx);
  }
  const ix = idx % hf.gridSize;
  const iz = (idx - ix) / hf.gridSize;
  if (ix > 0) check(idx - 1);
  if (ix + 1 < hf.gridSize) check(idx + 1);
  if (iz > 0) check(idx - hf.gridSize);
  if (iz + 1 < hf.gridSize) check(idx + hf.gridSize);
  return maxWater;
};

/**
 * Top block height of the voxel column at (wx, wz) whose nearest heightfield cell is `idx`:
 * the bilinear 1m elevation, clamped down to the cell floor when wetted and clamped up away from
 * bilinear sub-water pull-down on dry shore cells so shorelines stay watertight.
 */
export const columnTopHeight = (hf: ColumnTerrain, idx: number, wx: number, wz: number): number => {
  const rawH = Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz));
  const bedTop = Math.round(hf.heights[idx]!);
  if (hasStandingWater(hf.waterLevel[idx]!, bedTop)) return Math.min(rawH, bedTop);
  const maxWet = maxWetNeighborLevel(hf, idx, wx, wz);
  if (maxWet > rawH - 0.05) {
    if (bedTop > rawH) return Math.max(rawH, Math.min(bedTop, Math.ceil(maxWet)));
    if (bedTop === hf.seaLevel) return hf.seaLevel + 1;
  }
  return rawH;
};
