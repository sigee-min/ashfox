import type { WorldCompiledCave, WorldProduct } from '../../../../compiler/world/contract';
import { atlasTileIndex } from './worldAtlas';
import { pushTerrainQuad, type TerrainMeshBuffers } from './worldBuffer';
import { columnGridIndex, isWetColumn, type ChunkColumnScratch } from './worldColumns';
import { resolveColumnSurface } from './worldSurfaceTable';
import { aoQuadUv1, sampleAoColumn } from './worldTerrainAo';

const CAVE_TILE_IDX = atlasTileIndex('cave_stone');
const GRASS_TOP_IDX = atlasTileIndex('grass_top');
const MOSS_IDX = atlasTileIndex('moss');
const isTurfTile = (tileIdx: number): boolean => tileIdx === GRASS_TOP_IDX || tileIdx === MOSS_IDX;

/** Returns true when a <= 1.25m non-wet turf riser steps onto an adjacent dry turf block. */
const isConnectedTurfStep = (
  g: RiserGrid,
  d: RiserDir,
  lx: number,
  lz: number,
  top: number,
  yBot: number,
  topTile: number,
  outerWx: number,
  outerWz: number,
): boolean => {
  if (g.quantized || top - yBot > 1.25 || !isTurfTile(topTile)) return false;
  const [nlx, nlz] = [lx + d.dx, lz + d.dz];
  if (nlx >= 0 && nlz >= 0 && nlx < g.n && nlz < g.n) {
    const nIdx = nlz * g.n + nlx;
    return (
      !isWetColumn(g.scratch.heights[nIdx]!, g.scratch.waterTops[nIdx]!) &&
      isTurfTile(g.scratch.tiles[nIdx]!)
    );
  }
  const half = g.product.heightfield.size * 0.5;
  if (outerWx < -half || outerWx >= half || outerWz < -half || outerWz >= half) return false;
  const ao = sampleAoColumn(g.product, outerWx, outerWz, g.stepM);
  if (ao.wet) return false;
  const surf = resolveColumnSurface(
    g.product.heightfield,
    columnGridIndex(g.product.heightfield, outerWx, outerWz),
    { wx: outerWx, wz: outerWz, y: ao.height - 1, seed: g.scratch.seed },
  );
  return isTurfTile(surf.tileIdx);
};

/** Uses the connected turf layer across <= 1.25m dry turf steps instead of lip/dirt strata. */
export const pickRiserBandStrata = (
  g: RiserGrid,
  d: RiserDir,
  lx: number,
  lz: number,
  top: number,
  yBot: number,
  yTop: number,
  topTile: number,
  outerWx: number,
  outerWz: number,
  strata: readonly [number, number, number],
): readonly [number, number, number] =>
  yTop === top && isConnectedTurfStep(g, d, lx, lz, top, yBot, topTile, outerWx, outerWz)
    ? [topTile, topTile, topTile]
    : strata;

export interface RiserDir {
  readonly dx: number;
  readonly dz: number;
  readonly axis: 'x' | 'z';
  readonly sign: 1 | -1;
}

export const RISER_DIRS: readonly RiserDir[] = [
  { dx: 1, dz: 0, axis: 'x', sign: 1 },
  { dx: -1, dz: 0, axis: 'x', sign: -1 },
  { dx: 0, dz: 1, axis: 'z', sign: 1 },
  { dx: 0, dz: -1, axis: 'z', sign: -1 },
];

/** One meshed region (a chunk LOD or the horizon) whose side walls are being emitted. */
export interface RiserGrid {
  readonly product: WorldProduct;
  readonly scratch: ChunkColumnScratch;
  readonly n: number;
  readonly originX: number;
  readonly originZ: number;
  readonly stepM: number;
  /** Real LOD0 mesh step: the column grid the min-wall rule reads the neighbour on. */
  readonly lod0Step: number;
  /** Vertical wall layer: walls are cut on world multiples of it. */
  readonly layerM: number;
  /** Set for a ceil-max pyramid level: every top lies on `layerM` multiples. */
  readonly quantized: boolean;
}

type SolidInterval = readonly [number, number];

const segDistSq2d = (
  wx: number,
  wz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const [abx, abz] = [bx - ax, bz - az];
  const lenSq = abx * abx + abz * abz;
  const t =
    lenSq > 1e-6 ? Math.max(0, Math.min(1, ((wx - ax) * abx + (wz - az) * abz) / lenSq)) : 0;
  return (wx - (ax + abx * t)) ** 2 + (wz - (az + abz * t)) ** 2;
};

/** Returns merged solid vertical cave `[floorY, ceilingY]` cut intervals at `(wx, wz)`. */
const caveCutsAtPoint = (
  caves: readonly WorldCompiledCave[],
  wx: number,
  wz: number,
): SolidInterval[] => {
  const raw: [number, number][] = [];
  for (const cave of caves) {
    for (let i = 1; i < cave.segments.length; i += 1) {
      const a = cave.segments[i - 1]!;
      const b = cave.segments[i]!;
      if (b.breakBefore) continue;
      const r = Math.max(0.5, Math.max(a.radius, b.radius) - 0.05);
      if (segDistSq2d(wx, wz, a.center[0], a.center[2], b.center[0], b.center[2]) <= r * r) {
        raw.push([Math.min(a.floorY, b.floorY), Math.max(a.ceilingY, b.ceilingY)]);
      }
    }
  }
  if (raw.length <= 1) return raw;
  raw.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [raw[0]!];
  for (let i = 1; i < raw.length; i += 1) {
    const cur = raw[i]!;
    const last = merged[merged.length - 1]!;
    if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
    else merged.push(cur);
  }
  return merged;
};

export const subtractInterval = (
  solid: readonly SolidInterval[],
  cut: SolidInterval,
): readonly SolidInterval[] => {
  const out: SolidInterval[] = [];
  for (const [lo, hi] of solid) {
    if (cut[1] <= lo || cut[0] >= hi) {
      out.push([lo, hi]);
      continue;
    }
    if (cut[0] > lo) out.push([lo, cut[0]]);
    if (cut[1] < hi) out.push([cut[1], hi]);
  }
  return out;
};

/** Returns solid column Y intervals between `floor` and `top` after subtracting caves. */
export const columnSolidIntervals = (
  caves: readonly WorldCompiledCave[],
  wx: number,
  wz: number,
  top: number,
  floor: number,
): readonly SolidInterval[] => {
  let intervals: readonly SolidInterval[] = [[floor, top]];
  if (caves.length === 0) return intervals;
  for (const cut of caveCutsAtPoint(caves, wx, wz)) {
    if (cut[0] < top - 0.5 && cut[1] > cut[0] + 0.5) {
      intervals = subtractInterval(intervals, cut);
    }
  }
  return intervals;
};

const emitCellCaveCaps = (g: RiserGrid, lx: number, lz: number, buf: TerrainMeshBuffers): void => {
  const [x0, z0] = [g.originX + lx * g.stepM, g.originZ + lz * g.stepM];
  const [x1, z1] = [x0 + g.stepM, z0 + g.stepM];
  const top = g.scratch.heights[lz * g.n + lx]!;
  for (const [f, c] of caveCutsAtPoint(g.product.caves, x0 + g.stepM * 0.5, z0 + g.stepM * 0.5)) {
    if (f >= top - 0.5 || c <= f + 0.5) continue;
    pushTerrainQuad(
      buf,
      [x0, f, z0, x0, f, z1, x1, f, z1, x1, f, z0],
      [0, 1, 0],
      [0, 0, 0, g.stepM, g.stepM, g.stepM, g.stepM, 0],
      aoQuadUv1(0.45, 0.45, 0.45, 0.45, CAVE_TILE_IDX),
    );
    if (c < top) {
      pushTerrainQuad(
        buf,
        [x0, c, z0, x1, c, z0, x1, c, z1, x0, c, z1],
        [0, -1, 0],
        [0, 0, g.stepM, 0, g.stepM, g.stepM, 0, g.stepM],
        aoQuadUv1(0.28, 0.28, 0.28, 0.28, CAVE_TILE_IDX),
      );
    }
  }
};

/** Emits watertight voxel cave floors (+Y) and ceilings (-Y) across all LODs. */
export const emitWatertightCaveCaps = (g: RiserGrid, buf: TerrainMeshBuffers): void => {
  if (g.product.caves.length === 0) return;
  for (let lz = 0; lz < g.n; lz += 1) {
    for (let lx = 0; lx < g.n; lx += 1) emitCellCaveCaps(g, lx, lz, buf);
  }
};
