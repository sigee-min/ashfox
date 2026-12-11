import { placementBounds, placementsOverlap, type PlacementBox } from './footprint';

type Xz = readonly [number, number];

interface TerrainGrid {
  readonly size: number;
  readonly gridSize: number;
  readonly cellSize: number;
}

export interface GridCellHit {
  readonly idx: number;
  readonly cx: number;
  readonly cz: number;
}

const PATH_GAP_M = 0.1;
export const PROP_GAP_M = 0.1;

/** Snap a site's world XZ to its stamped voxel column centre. */
export const blockCentre = ([x, z]: Xz): Xz => [Math.floor(x) + 0.5, Math.floor(z) + 0.5];

export const growPlacementBox = (box: PlacementBox, gap: number): PlacementBox => ({
  ...box,
  footprint: [box.footprint[0] + gap * 2, box.footprint[1] + gap * 2],
});

export const pathHalfClearance = (width: number): number => width * 0.5 + PATH_GAP_M;

/** Visit overlapping sample-centred cells in row order, excluding edge-only contact. */
export function* intersectingCells(
  { size, gridSize, cellSize }: TerrainGrid,
  box: PlacementBox,
): Generator<GridCellHit> {
  const b = placementBounds(box);
  const half = size * 0.5;
  const minGx = Math.max(0, Math.floor((b.minX + half) / cellSize));
  const maxGx = Math.min(gridSize - 1, Math.ceil((b.maxX + half) / cellSize));
  const minGz = Math.max(0, Math.floor((b.minZ + half) / cellSize));
  const maxGz = Math.min(gridSize - 1, Math.ceil((b.maxZ + half) / cellSize));
  const footprint: Xz = [cellSize, cellSize];
  for (let gz = minGz; gz <= maxGz; gz += 1) {
    const cz = gz * cellSize - half;
    for (let gx = minGx; gx <= maxGx; gx += 1) {
      const cx = gx * cellSize - half;
      if (placementsOverlap(box, { position: [cx, 0, cz], facingDeg: 0, footprint })) {
        yield { idx: gz * gridSize + gx, cx, cz };
      }
    }
  }
}
