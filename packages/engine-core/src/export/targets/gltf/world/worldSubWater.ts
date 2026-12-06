import type { WorldCompiledCave } from '../../../../compiler/world/contract';
import {
  packWaterDepth,
  pushQuadCascade,
  pushQuadDepth,
  pushQuadFlat,
  type GreedyMeshBuffers,
} from './worldBuffer';
import { computePointSkyAccess } from './worldSkyLight';
import { collectVaultCutsAtPoint } from './worldSubCuts';
import type { WaterGrid } from './worldWaterChutes';

const WATER_UV_METRES = 8;

interface SubWaterCell {
  readonly wy: number;
  readonly depth: number;
  readonly sky: number;
  readonly lx: number;
  readonly lz: number;
}

const findSubWaterLevel = (caves: readonly WorldCompiledCave[], wx: number, wz: number): number => {
  let wl = -Infinity;
  for (const c of caves) {
    if (c.waterLevel === undefined) continue;
    const inSeg = c.segments.some(
      (s) => Math.hypot(wx - s.center[0], wz - s.center[2]) <= s.radius + 0.5,
    );
    const inChamber = c.chambers.some(
      (ch) => Math.hypot((wx - ch.center[0]) / ch.rx, (wz - ch.center[2]) / ch.rz) <= 1.0,
    );
    if (inSeg || inChamber) wl = Math.max(wl, c.waterLevel);
  }
  return wl;
};

const emitSubWaterQuad = (grid: WaterGrid, buf: GreedyMeshBuffers, w: SubWaterCell): void => {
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

const sampleSubWaterCell = (grid: WaterGrid, lx: number, lz: number): SubWaterCell | null => {
  const caves = grid.product.caves;
  const wx = grid.originX + (lx + 0.5) * grid.stepM;
  const wz = grid.originZ + (lz + 0.5) * grid.stepM;
  const cuts = collectVaultCutsAtPoint(caves, wx, wz, grid.stepM);
  if (cuts.length === 0) return null;
  const wl = findSubWaterLevel(caves, wx, wz);
  if (!Number.isFinite(wl)) return null;
  const cut = cuts[0]!;
  const depth = wl - cut.floorY;
  if (depth <= 0.05 || wl >= cut.ceilingY - 0.5) return null;
  return {
    wy: wl,
    depth,
    sky: computePointSkyAccess(grid.product, wx, wl, wz, true),
    lx,
    lz,
  };
};

/** Emits subterranean water surfaces inside flooded cave segments and chambers. */
export const emitSubterraneanWater = (grid: WaterGrid, buf: GreedyMeshBuffers): void => {
  if (!grid.product.caves.some((c) => c.waterLevel !== undefined) || !buf.skyAccess) return;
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
