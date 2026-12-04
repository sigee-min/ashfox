import type { WorldCompiledCave, WorldProduct } from '../../../../compiler/world/contract';
import { sampleVoxelColumnHeight, type ChunkColumnScratch } from './worldColumns';
import { emitRiserSpanByTile } from './worldRiserSpan';
import type { GreedyMeshBuffers } from './worldBuffer';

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

const riserYBot = (
  product: WorldProduct,
  heights: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  lx: number,
  lz: number,
  d: RiserDir,
): number => {
  const nlx = lx + d.dx;
  const nlz = lz + d.dz;
  const onEdge = nlx < 0 || nlz < 0 || nlx >= n || nlz >= n;
  const nbH = onEdge
    ? sampleVoxelColumnHeight(product, originX + (nlx + 0.5) * stepM, originZ + (nlz + 0.5) * stepM)
    : heights[nlz * n + nlx]!;
  return onEdge ? Math.min(nbH, heights[lz * n + lx]! - skirtDepth) : nbH;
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

const emitCarvedRiser = (
  buf: GreedyMeshBuffers,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixedCoord: number,
  startCoord: number,
  spanLen: number,
  yBot: number,
  yTop: number,
  topTileIdx: number,
  cuts: readonly (readonly [number, number])[],
  tileM: number,
): void => {
  let cursor = yBot;
  for (const [cutBot, cutTop] of cuts) {
    if (cutTop <= cursor || cutBot >= yTop) continue;
    if (cutBot > cursor) {
      emitRiserSpanByTile(
        buf,
        axis,
        sign,
        fixedCoord,
        startCoord,
        spanLen,
        cursor,
        cutBot,
        topTileIdx,
        tileM,
      );
    }
    cursor = Math.max(cursor, cutTop);
  }
  if (cursor < yTop) {
    emitRiserSpanByTile(
      buf,
      axis,
      sign,
      fixedCoord,
      startCoord,
      spanLen,
      cursor,
      yTop,
      topTileIdx,
      tileM,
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
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  d: RiserDir,
  u: number,
  nextV: number,
  h: number,
  yBot: number,
  key: number,
  cutKey: string,
): boolean => {
  const nlx = d.axis === 'x' ? u : nextV;
  const nlz = d.axis === 'x' ? nextV : u;
  const nIdx = nlz * n + nlx;
  if (scratch.heights[nIdx] !== h || scratch.keys[nIdx] !== key) return false;
  if (
    riserYBot(product, scratch.heights, n, originX, originZ, stepM, skirtDepth, nlx, nlz, d) !==
    yBot
  )
    return false;
  if (product.caves.length === 0) return true;
  const fixedCoord = (d.axis === 'x' ? originX : originZ) + (u + (d.sign > 0 ? 1 : 0)) * stepM;
  const alongOrigin = d.axis === 'x' ? originZ : originX;
  const cuts = riserCutsAt(product, d.axis, fixedCoord, alongOrigin + (nextV + 0.5) * stepM);
  return riserCutKey(cuts) === cutKey;
};

const measureRiserSpan = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  d: RiserDir,
  u: number,
  v: number,
  h: number,
  yBot: number,
  key: number,
  cutKey: string,
): number => {
  let span = 1;
  while (
    v + span < n &&
    matchesNextRiserCell(
      product,
      scratch,
      n,
      originX,
      originZ,
      stepM,
      skirtDepth,
      d,
      u,
      v + span,
      h,
      yBot,
      key,
      cutKey,
    )
  ) {
    span += 1;
  }
  return span;
};

/**
 * Emits greedy riser spans along one grid row/column in `d` direction. Textured meshes split
 * each span per atlas tile (`riserTileM`, at least 2 m, since atlas tiles cannot wrap); an
 * untextured mesh passes `Infinity` and gets one quad per run and band.
 */
export const emitRiserLine = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  skirtDepth: number,
  d: RiserDir,
  u: number,
  buf: GreedyMeshBuffers,
  riserTileM = Math.max(2, stepM),
): void => {
  const { heights, keys, tiles } = scratch;
  const fixed = (d.axis === 'x' ? originX : originZ) + (u + (d.sign > 0 ? 1 : 0)) * stepM;
  const alongOrigin = d.axis === 'x' ? originZ : originX;
  let v = 0;
  while (v < n) {
    const lx = d.axis === 'x' ? u : v;
    const lz = d.axis === 'x' ? v : u;
    const idx = lz * n + lx;
    const h = heights[idx]!;
    const yBot = riserYBot(product, heights, n, originX, originZ, stepM, skirtDepth, lx, lz, d);
    if (h <= yBot) {
      v += 1;
      continue;
    }
    const cuts = riserCutsAt(product, d.axis, fixed, alongOrigin + (v + 0.5) * stepM);
    const span = measureRiserSpan(
      product,
      scratch,
      n,
      originX,
      originZ,
      stepM,
      skirtDepth,
      d,
      u,
      v,
      h,
      yBot,
      keys[idx]!,
      riserCutKey(cuts),
    );
    emitCarvedRiser(
      buf,
      d.axis,
      d.sign,
      fixed,
      alongOrigin + v * stepM,
      span * stepM,
      yBot,
      h,
      tiles[idx]!,
      cuts,
      riserTileM,
    );
    v += span;
  }
};
