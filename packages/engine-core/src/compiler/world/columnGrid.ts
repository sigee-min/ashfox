import { computeWorldBaseStep } from '../../project/world/limits';
import type { WorldHeightfield } from './contract';
export type ColumnGrid = Pick<WorldHeightfield, 'size' | 'chunkSize' | 'gridSize'>;
type Xz = readonly [number, number];
/**
 * The LOD0 voxel column grid of every chunk: `n x n` columns of `step` metres. It is the one
 * authority shared by the LOD0 mesher and the chunk `.height.bin` sidecar.
 */
export const worldLod0ColumnGrid = (
  hf: ColumnGrid,
): { readonly baseStep: number; readonly n: number; readonly step: number } => {
  const baseStep = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  const n = Math.max(1, Math.round(hf.chunkSize / baseStep));
  return { baseStep, n, step: hf.chunkSize / n };
};

/** Global indices stay continuous across chunk seams. No clamping for placement. */
export const columnAddress = (grid: ColumnGrid, value: number, step: number): number =>
  Math.floor((value + grid.size / 2) / step + 1e-9);

export const columnCoordinate = (grid: ColumnGrid, index: number, step: number): number => {
  const n = Math.round(grid.chunkSize / step);
  const chunk = Math.floor(index / n);
  const origin = -grid.size / 2 + (chunk / Math.round(grid.size / grid.chunkSize)) * grid.size;
  return origin + (index - chunk * n + 0.5) * step;
};

export const lodColumnCentre = (grid: ColumnGrid, value: number, step: number): number => {
  const last = Math.round(grid.size / step) - 1;
  return columnCoordinate(
    grid,
    Math.max(0, Math.min(last, columnAddress(grid, value, step))),
    step,
  );
};

export const blockCentre = (grid: ColumnGrid, [x, z]: Xz): Xz => {
  const { step } = worldLod0ColumnGrid(grid);
  const center = (v: number) => columnCoordinate(grid, columnAddress(grid, v, step), step);
  return [center(x), center(z)];
};
