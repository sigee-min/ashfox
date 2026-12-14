import { WATER_UV_METRES } from './waterUv';
import {
  packWaterDepth,
  pushQuadCascade,
  pushQuadDepth,
  pushQuadFlat,
  type GreedyMeshBuffers,
} from './worldBuffer';
import { computePointSkyAccess } from './worldSkyLight';
import { visitCutsAtPoint } from './worldSubCuts';
import { subterraneanIndex } from './worldSubIndex';
import type { WaterGrid } from './worldWaterChutes';

type SubGrid = Pick<WaterGrid, 'product' | 'originX' | 'originZ' | 'n' | 'stepM'>;

interface SubWaterCell {
  readonly wy: number;
  readonly depth: number;
  readonly sky: number;
  readonly lx: number;
  readonly lz: number;
}

const emitSubWaterQuad = (grid: SubGrid, buf: GreedyMeshBuffers, w: SubWaterCell): void => {
  const x0 = grid.originX + w.lx * grid.stepM;
  const z0 = grid.originZ + w.lz * grid.stepM;
  const x1 = x0 + grid.stepM;
  const z1 = z0 + grid.stepM;
  pushQuadFlat(
    buf,
    x0,
    w.wy,
    z0,
    x0,
    w.wy,
    z1,
    x1,
    w.wy,
    z1,
    x1,
    w.wy,
    z0,
    0,
    1,
    0,
    x0 / WATER_UV_METRES,
    z0 / WATER_UV_METRES,
    x0 / WATER_UV_METRES,
    z1 / WATER_UV_METRES,
    x1 / WATER_UV_METRES,
    z1 / WATER_UV_METRES,
    x1 / WATER_UV_METRES,
    z0 / WATER_UV_METRES,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
  );
  buf.uv1?.push(0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05, 0.05);
  const packedD = packWaterDepth(w.depth, 0);
  pushQuadDepth(buf, packedD, packedD, packedD, packedD);
  pushQuadCascade(buf, [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0]);
  buf.skyAccess!.push(w.sky, w.sky, w.sky, w.sky);
};

const sampleSubWaterCell = (grid: SubGrid, lx: number, lz: number): SubWaterCell | null => {
  const wx = grid.originX + (lx + 0.5) * grid.stepM;
  const wz = grid.originZ + (lz + 0.5) * grid.stepM;
  // A chamber owns its pool. Else use the closest spine sample, including dry samples.
  let best = Infinity;
  let wl: number | undefined;
  let floor = 0;
  let ceiling = 0;
  visitCutsAtPoint(grid.product, wx, wz, grid.stepM, (cut, owner) => {
    if (best < 0) return;
    if (owner.kind === 'chamber') {
      best = -1;
      wl = owner.chamber.waterLevel;
    } else {
      const { a, b } = owner;
      const da = (wx - a.center[0]) ** 2 + (wz - a.center[2]) ** 2;
      const db = (wx - b.center[0]) ** 2 + (wz - b.center[2]) ** 2;
      const distance = Math.min(da, db);
      const local = da <= db ? a : b;
      if (distance >= best || distance > (local.radius + 0.5) ** 2) return;
      best = distance;
      wl = local.waterLevel;
    }
    floor = cut.floorY;
    ceiling = cut.ceilingY;
  });
  if (wl === undefined) return null;
  const depth = wl - floor;
  if (depth <= 0.05 || wl >= ceiling - 0.5) return null;
  return {
    wy: wl,
    depth,
    sky: computePointSkyAccess(grid.product, wx, wl, wz, true),
    lx,
    lz,
  };
};

/** Emits subterranean water surfaces inside flooded cave segments and chambers. */
export const emitSubterraneanWater = (grid: SubGrid, buf: GreedyMeshBuffers): void => {
  if (!buf.skyAccess || !subterraneanIndex(grid.product).hasWater) return;
  const cells: SubWaterCell[] = [];
  for (let z = 0; z < grid.n; z += 1) {
    for (let x = 0; x < grid.n; x += 1) {
      const cell = sampleSubWaterCell(grid, x, z);
      if (cell) cells.push(cell);
    }
  }
  if (cells.length === 0) return;
  while (buf.skyAccess.length < buf.positions.length / 3) buf.skyAccess.push(1.0);
  for (const w of cells) emitSubWaterQuad(grid, buf, w);
};
