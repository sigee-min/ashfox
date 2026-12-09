import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureGrid } from '../contract';
import { SUBVOXEL_UNITS_PER_BLOCK as U, type SubVoxelBoxIR } from './contract';

const firstCell = (from: number): number => Math.max(0, Math.floor(from / U));
const endCell = (to: number, limit: number): number =>
  Math.min(limit, Math.floor((to - 0.01) / U) + 1);

const addPane = (deltas: Int32Array, size: IntVec3, box: SubVoxelBoxIR): void => {
  const [w, h, d] = size;
  const [fx, fy, fz] = box.from_16;
  const [tx, ty, tz] = box.to_16;
  const x0 = firstCell(fx);
  const x1 = endCell(tx, w);
  const y0 = firstCell(fy);
  const y1 = endCell(ty, h);
  const z0 = firstCell(fz);
  const z1 = endCell(tz, d);
  if (!(x0 < x1 && y0 < y1 && z0 < z1)) return;

  // The leading sentinel on each axis holds the zero prefix before the grid.
  const rowStride = w + 2;
  const layerStride = rowStride * (d + 2);
  const nearBottom = (y0 + 1) * layerStride + (z0 + 1) * rowStride + 1;
  const farBottom = nearBottom + (z1 - z0) * rowStride;
  const nearTop = nearBottom + (y1 - y0) * layerStride;
  const farTop = nearTop + (z1 - z0) * rowStride;
  deltas[nearBottom + x0]! += 1;
  deltas[nearBottom + x1]! -= 1;
  deltas[farBottom + x0]! -= 1;
  deltas[farBottom + x1]! += 1;
  deltas[nearTop + x0]! -= 1;
  deltas[nearTop + x1]! += 1;
  deltas[farTop + x0]! += 1;
  deltas[farTop + x1]! -= 1;
};

const accumulateCoverage = (deltas: Int32Array, [w, h, d]: IntVec3): Uint8Array => {
  const coverage = new Uint8Array(w * h * d);
  const rowStride = w + 2;
  const layerStride = rowStride * (d + 2);
  let voxel = 0;
  for (let y = 1; y <= h; y += 1) {
    for (let z = 1; z <= d; z += 1) {
      const rowStart = y * layerStride + z * rowStride;
      let xPrefix = 0;
      for (let x = 1; x <= w; x += 1) {
        const i = rowStart + x;
        xPrefix += deltas[i]!;
        // Integrate the current X prefix with the already integrated rows and layers.
        const count =
          xPrefix +
          deltas[i - rowStride]! +
          deltas[i - layerStride]! -
          deltas[i - layerStride - rowStride]!;
        deltas[i] = count;
        coverage[voxel++] = count > 0 ? 1 : 0;
      }
    }
  }
  return coverage;
};

/** Marks the union of pane bounds in voxel order in O(panes + visible grid volume). */
export const buildWindowCoverage = (
  grid: Pick<StructureGrid, 'size' | 'interiors'>,
  maxY: number,
): ArrayLike<number> | undefined => {
  if (!grid.interiors?.length || !(maxY > 0)) return undefined;
  const [w, , d] = grid.size;
  const h = Math.ceil(maxY);
  const size: IntVec3 = [w, h, d];
  let deltas: Int32Array | undefined;
  for (const room of grid.interiors) {
    for (const pane of room.window_panes) {
      deltas ??= new Int32Array((w + 2) * (h + 2) * (d + 2));
      addPane(deltas, size, pane.box);
    }
  }
  return deltas && accumulateCoverage(deltas, size);
};
