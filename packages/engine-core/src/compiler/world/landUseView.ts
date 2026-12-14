import type { WorldLandUse, WorldLandUseMask } from './contract';
import { WORLD_LAND_USE_KINDS } from './contractWorldEnv';

type Raster = Omit<WorldLandUseMask, 'gridSize'>;
interface Crop extends Raster {
  readonly x0: number;
  readonly z0: number;
  readonly width: number;
}

export interface LandUseView {
  readonly cells: Uint8Array;
  readonly sample: (wx: number, wz: number) => WorldLandUse;
}

const view = (
  { size, cellSize, cells }: Raster,
  index: (x: number, z: number) => number,
): LandUseView => {
  const half = size * 0.5;
  const cell = (world: number) => Math.round((world + half) / cellSize);
  return {
    cells,
    sample: (wx, wz) => WORLD_LAND_USE_KINDS[cells[index(cell(wx), cell(wz))] ?? 0] ?? 'wild',
  };
};

export const fullLandUse = (mask: WorldLandUseMask): LandUseView => {
  const { gridSize } = mask;
  const clamp = (i: number) => Math.max(0, Math.min(gridSize - 1, i));
  return view(mask, (x, z) => clamp(z) * gridSize + clamp(x));
};

export const croppedLandUse = (crop: Crop): LandUseView => {
  const { width, x0, z0 } = crop;
  return view(crop, (x, z) => {
    const col = x - x0;
    // Rows outside the crop and incomplete rows read missing cells. Never wrap columns.
    return col < 0 || col >= width ? -1 : (z - z0) * width + col;
  });
};
