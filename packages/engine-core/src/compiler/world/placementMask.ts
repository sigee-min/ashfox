import { isPointInPlacement, placementBounds, type PlacementBox } from './footprint';
import { gridWorldCoord } from './noise';

const ROAD_MARGIN = 1.35;
const ALIGNMENT_MARGIN = 0.4;
export interface BuildingMasks {
  readonly buildings: Uint8Array;
  readonly tightBuildings: Uint8Array;
}

export const markPlacementCells = (
  out: BuildingMasks,
  p: PlacementBox,
  gridSize: number,
  size: number,
): void => {
  // Pad in local space before rotating so the outer corners survive the broad phase.
  const bounds = placementBounds({
    position: p.position,
    facingDeg: p.facingDeg,
    footprint: [p.footprint[0] + 2 * ROAD_MARGIN, p.footprint[1] + 2 * ROAD_MARGIN],
  });
  const grid = (v: number) => ((v + size / 2) * (gridSize - 1)) / size;
  const x0 = Math.max(0, Math.floor(grid(bounds.minX)));
  const x1 = Math.min(gridSize - 1, Math.ceil(grid(bounds.maxX)));
  const z0 = Math.max(0, Math.floor(grid(bounds.minZ)));
  const z1 = Math.min(gridSize - 1, Math.ceil(grid(bounds.maxZ)));
  for (let gz = z0; gz <= z1; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    for (let gx = x0; gx <= x1; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      if (!isPointInPlacement(p, wx, wz, ROAD_MARGIN)) continue;
      const index = gz * gridSize + gx;
      out.buildings[index] = 1;
      if (isPointInPlacement(p, wx, wz, ALIGNMENT_MARGIN)) out.tightBuildings[index] = 1;
    }
  }
};
