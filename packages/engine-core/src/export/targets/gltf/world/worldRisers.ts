import type { WorldCompiledCave, WorldProduct } from '../../../../compiler/world/contract';
import { atlasTileIndex } from './worldAtlas';
import { borderWallBottom } from './worldBorder';
import { columnGridIndex, isWetColumn, type ChunkColumnScratch } from './worldColumns';
import { emitRiserSpanByTile, type RiserFace } from './worldRiserSpan';
import type { TerrainMeshBuffers } from './worldBuffer';
import { resolveColumnSurface } from './worldSurfaceTable';
import { sampleAoColumn } from './worldTerrainAo';

const GRASS_TOP_IDX = atlasTileIndex('grass_top');
const MOSS_IDX = atlasTileIndex('moss');
const isTurfTile = (tileIdx: number): boolean => tileIdx === GRASS_TOP_IDX || tileIdx === MOSS_IDX;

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
  /**
   * Set for a ceil-max pyramid level: every top is a multiple of `layerM`, and border-wall bottoms
   * round down to one, so every wall vertex lies on the level's lattice.
   */
  readonly quantized: boolean;
}

const faceFixed = (g: RiserGrid, d: RiserDir, u: number): number =>
  (d.axis === 'x' ? g.originX : g.originZ) + (u + (d.sign > 0 ? 1 : 0)) * g.stepM;

const alongOrigin = (g: RiserGrid, d: RiserDir): number => (d.axis === 'x' ? g.originZ : g.originX);

/**
 * Bottom of the wall on cell (u, v)'s `d` face. Inside the region the neighbour column is the
 * only owner candidate: the higher column owns the face. On the region border the min-wall rule
 * takes the lowest top of every LOD the neighbour can show; the world edge closes a short rim. A
 * pyramid level rounds that bottom down to its layer, so a coarse wall reaches at least as low.
 */
const riserYBot = (g: RiserGrid, d: RiserDir, u: number, v: number): number => {
  const [lx, lz] = d.axis === 'x' ? [u, v] : [v, u];
  const [nlx, nlz] = [lx + d.dx, lz + d.dz];
  if (nlx >= 0 && nlz >= 0 && nlx < g.n && nlz < g.n) return g.scratch.heights[nlz * g.n + nlx]!;
  const a0 = alongOrigin(g, d) + v * g.stepM;
  const bottom = borderWallBottom(
    g.product.heightfield,
    g.lod0Step,
    d.axis,
    d.sign,
    faceFixed(g, d, u),
    a0,
    a0 + g.stepM,
    g.scratch.heights[lz * g.n + lx]!,
  );
  return g.quantized ? Math.floor(bottom / g.layerM + 1e-9) * g.layerM : bottom;
};

const segDistSq2d = (
  wx: number,
  wz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number => {
  const abx = bx - ax;
  const abz = bz - az;
  const lenSq = abx * abx + abz * abz;
  const t =
    lenSq > 1e-6 ? Math.max(0, Math.min(1, ((wx - ax) * abx + (wz - az) * abz) / lenSq)) : 0;
  const dx = wx - (ax + abx * t);
  const dz = wz - (az + abz * t);
  return dx * dx + dz * dz;
};

const mergeCutIntervals = (
  raw: readonly (readonly [number, number])[],
): readonly (readonly [number, number])[] => {
  if (raw.length <= 1) return raw;
  const sorted = [...raw].sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [[sorted[0]![0], sorted[0]![1]]];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const last = merged[merged.length - 1]!;
    if (cur[0] <= last[1]) last[1] = Math.max(last[1], cur[1]);
    else merged.push([cur[0], cur[1]]);
  }
  return merged;
};

const findCaveRiserCuts = (
  caves: readonly WorldCompiledCave[],
  wx: number,
  wz: number,
): readonly (readonly [number, number])[] => {
  if (caves.length === 0) return [];
  const hits: [number, number][] = [];
  for (const cave of caves) {
    for (let i = 1; i < cave.segments.length; i += 1) {
      const a = cave.segments[i - 1]!;
      const b = cave.segments[i]!;
      if (b.breakBefore) continue;
      const r = Math.max(0.5, Math.max(a.radius, b.radius) - 0.05);
      if (segDistSq2d(wx, wz, a.center[0], a.center[2], b.center[0], b.center[2]) <= r * r) {
        hits.push([Math.min(a.floorY, b.floorY), Math.max(a.ceilingY, b.ceilingY)]);
      }
    }
  }
  return mergeCutIntervals(hits);
};

const riserCutKey = (cuts: readonly (readonly [number, number])[]): string =>
  cuts.length === 0 ? '' : cuts.map(([a, b]) => `${a}:${b}`).join(',');

const isConnectedTurfStep = (
  g: RiserGrid,
  d: RiserDir,
  u: number,
  v: number,
  h: number,
  yBot: number,
  topTile: number,
): boolean => {
  if (g.quantized || h - yBot > 1.25 || !isTurfTile(topTile)) return false;
  const [lx, lz] = d.axis === 'x' ? [u, v] : [v, u];
  const [nlx, nlz] = [lx + d.dx, lz + d.dz];
  if (nlx >= 0 && nlz >= 0 && nlx < g.n && nlz < g.n) {
    const nIdx = nlz * g.n + nlx;
    return (
      !isWetColumn(g.scratch.heights[nIdx]!, g.scratch.waterTops[nIdx]!) &&
      isTurfTile(g.scratch.tiles[nIdx]!)
    );
  }
  const wx = g.originX + (nlx + 0.5) * g.stepM;
  const wz = g.originZ + (nlz + 0.5) * g.stepM;
  const hf = g.product.heightfield;
  const half = hf.size * 0.5;
  if (wx < -half || wx >= half || wz < -half || wz >= half) return false;
  const ao = sampleAoColumn(g.product, wx, wz, g.stepM);
  if (ao.wet) return false;
  const surf = resolveColumnSurface(hf, columnGridIndex(hf, wx, wz), {
    wx,
    wz,
    y: ao.height - 1,
    seed: g.scratch.seed,
  });
  return isTurfTile(surf.tileIdx);
};

const emitCarvedRiser = (
  buf: TerrainMeshBuffers,
  face: RiserFace,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  topTileIdx: number,
  cuts: readonly (readonly [number, number])[],
  connectedTurf: boolean,
): void => {
  let cursor = yBot;
  for (const [cutBot, cutTop] of cuts) {
    if (cutTop <= cursor || cutBot >= yTop) continue;
    if (cutBot > cursor) {
      emitRiserSpanByTile(
        buf,
        face,
        startCoord,
        spanLen,
        cursor,
        cutBot,
        yTop,
        topTileIdx,
        connectedTurf,
      );
    }
    cursor = Math.max(cursor, cutTop);
  }
  if (cursor < yTop) {
    emitRiserSpanByTile(
      buf,
      face,
      startCoord,
      spanLen,
      cursor,
      yTop,
      yTop,
      topTileIdx,
      connectedTurf,
    );
  }
};

const riserCutsAt = (
  product: WorldProduct,
  axis: 'x' | 'z',
  fixedCoord: number,
  alongCoord: number,
): readonly (readonly [number, number])[] =>
  product.caves.length === 0
    ? []
    : findCaveRiserCuts(
        product.caves,
        axis === 'x' ? fixedCoord : alongCoord,
        axis === 'x' ? alongCoord : fixedCoord,
      );

const matchesNextRiserCell = (
  g: RiserGrid,
  d: RiserDir,
  u: number,
  nextV: number,
  h: number,
  yBot: number,
  key: number,
  cutKey: string,
  connectedTurf: boolean,
): boolean => {
  const nIdx = d.axis === 'x' ? nextV * g.n + u : u * g.n + nextV;
  if (g.scratch.heights[nIdx] !== h || g.scratch.keys[nIdx] !== key) return false;
  if (riserYBot(g, d, u, nextV) !== yBot) return false;
  if (isConnectedTurfStep(g, d, u, nextV, h, yBot, g.scratch.tiles[nIdx]!) !== connectedTurf)
    return false;
  if (g.product.caves.length === 0) return true;
  const along = alongOrigin(g, d) + (nextV + 0.5) * g.stepM;
  return riserCutKey(riserCutsAt(g.product, d.axis, faceFixed(g, d, u), along)) === cutKey;
};

const measureRiserSpan = (
  g: RiserGrid,
  d: RiserDir,
  u: number,
  v: number,
  h: number,
  yBot: number,
  key: number,
  cutKey: string,
  connectedTurf: boolean,
): number => {
  let span = 1;
  while (
    v + span < g.n &&
    matchesNextRiserCell(g, d, u, v + span, h, yBot, key, cutKey, connectedTurf)
  ) {
    span += 1;
  }
  return span;
};

/**
/**
 * Emits the side walls along one grid row/column in `d` direction. Runs of equal cells share one
 * pass, but the span emitter still cuts every wall into one tile per world-grid cell and layer.
 */
export const emitRiserLine = (g: RiserGrid, d: RiserDir, u: number, buf: TerrainMeshBuffers) => {
  const { heights, keys, tiles } = g.scratch;
  const face: RiserFace = {
    axis: d.axis,
    sign: d.sign,
    fixed: faceFixed(g, d, u),
    tileM: g.stepM,
    layerM: g.layerM,
    stretchLip: !g.quantized && g.stepM > 1,
    seed: g.scratch.seed,
    ...(g.quantized || g.stepM <= g.lod0Step ? { product: g.product } : {}),
  };
  let v = 0;
  while (v < g.n) {
    const idx = d.axis === 'x' ? v * g.n + u : u * g.n + v;
    const h = heights[idx]!;
    const yBot = riserYBot(g, d, u, v);
    if (h <= yBot) {
      v += 1;
      continue;
    }
    const along = alongOrigin(g, d) + (v + 0.5) * g.stepM;
    const cuts = riserCutsAt(g.product, d.axis, face.fixed, along);
    const connectedTurf = isConnectedTurfStep(g, d, u, v, h, yBot, tiles[idx]!);
    const span = measureRiserSpan(
      g,
      d,
      u,
      v,
      h,
      yBot,
      keys[idx]!,
      riserCutKey(cuts),
      connectedTurf,
    );
    const start = alongOrigin(g, d) + v * g.stepM;
    emitCarvedRiser(buf, face, start, span * g.stepM, yBot, h, tiles[idx]!, cuts, connectedTurf);
    v += span;
  }
};
