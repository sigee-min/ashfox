/**
 * Ownership: base elevation sampling and bounded node-grid priority-flood drainage (#3716).
 * Guarantees: spacing S starts at 16 m and doubles until each axis has <= 257 nodes,
 * sea connects to the domain edge, priority flood has strict total order (level, raw, z, x),
 * and every non-lake 8-neighbour of a lake node has raw >= lake level. A depression that reaches a
 * basin without water retention holds water only below sea level, on the same drainage tree.
 */

import { oceanOf } from './ocean';
import { streams } from './channel';
import { candidates, dryAt, blendHeight, contributors, presetTicks } from './fields';
import { formatId, tileOfBlock } from './coords';
import {
  MAX_NODE_DIM,
  type TerrainWork,
  type CatchmentSummary,
  type DrainageGrid,
  type LakeSummary,
  type NormalizedTerrain,
  type RegionEdit,
} from './types';

const D4: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const D8: readonly (readonly [number, number])[] = [...D4, [1, 1], [-1, 1], [1, -1], [-1, -1]];

const compareNodes = (a: number, b: number, levels: Int32Array, rawTicks: Int32Array): number =>
  levels[a]! - levels[b]! || rawTicks[a]! - rawTicks[b]! || a - b;

const heapPush = (
  heap: number[],
  index: number,
  levels: Int32Array,
  rawTicks: Int32Array,
): void => {
  let i = heap.length;
  heap.push(index);
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (compareNodes(heap[p]!, heap[i]!, levels, rawTicks) <= 0) break;
    [heap[p], heap[i]] = [heap[i]!, heap[p]!];
    i = p;
  }
};

const heapPop = (heap: number[], levels: Int32Array, rawTicks: Int32Array): number => {
  const top = heap[0]!;
  const last = heap.pop()!;
  if (heap.length === 0) return top;
  heap[0] = last;
  let i = 0;
  while (true) {
    const l = i * 2 + 1;
    let best = l < heap.length && compareNodes(heap[l]!, heap[i]!, levels, rawTicks) < 0 ? l : i;
    if (l + 1 < heap.length && compareNodes(heap[l + 1]!, heap[best]!, levels, rawTicks) < 0) {
      best = l + 1;
    }
    if (best === i) break;
    [heap[i], heap[best]] = [heap[best]!, heap[i]!];
    i = best;
  }
  return top;
};

interface FloodGrid {
  nx: number;
  nz: number;
  rawTicks: Int32Array;
  levelTicks: Int32Array;
  parent: Int32Array;
  lakeRoot: Int32Array;
  isSea: Uint8Array;
  visited: Uint8Array;
}

const seedEdges = (grid: FloodGrid, seaTicks: number): number[] => {
  const { nx, nz, rawTicks, levelTicks, isSea, visited } = grid;
  const heap: number[] = [];
  const queue: number[] = [];
  const edges: number[] = [];
  const addSea = (idx: number): void => {
    isSea[idx] = visited[idx] = 1;
    levelTicks[idx] = seaTicks;
    queue.push(idx);
  };
  for (let gz = 0; gz < nz; gz += 1) {
    for (let gx = 0; gx < nx; gx += 1) {
      if (gx === 0 || gz === 0 || gx === nx - 1 || gz === nz - 1) edges.push(gz * nx + gx);
    }
  }
  for (const idx of edges) if (!visited[idx] && rawTicks[idx]! < seaTicks) addSea(idx);
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    const [cx, cz] = [cur % nx, (cur / nx) | 0];
    for (const [dx, dz] of D4) {
      const [ex, ez] = [cx + dx, cz + dz];
      const n = ez * nx + ex;
      if (ex >= 0 && ez >= 0 && ex < nx && ez < nz && !visited[n] && rawTicks[n]! < seaTicks) {
        addSea(n);
      }
    }
  }
  for (const idx of queue) heapPush(heap, idx, levelTicks, rawTicks);
  for (const idx of edges) {
    if (!visited[idx]) {
      visited[idx] = 1;
      heapPush(heap, idx, levelTicks, rawTicks);
    }
  }
  return heap;
};

const runFlood = (grid: FloodGrid, heap: number[]): Int32Array => {
  const { nx, nz, rawTicks, levelTicks, parent, lakeRoot, isSea, visited } = grid;
  const order = new Int32Array(nx * nz);
  let popped = 0;
  while (heap.length > 0) {
    const cur = heapPop(heap, levelTicks, rawTicks);
    order[popped++] = cur;
    const [cx, cz, curLv] = [cur % nx, (cur / nx) | 0, levelTicks[cur]!];
    for (const [dx, dz] of D8) {
      const [ex, ez] = [cx + dx, cz + dz];
      if (ex < 0 || ez < 0 || ex >= nx || ez >= nz) continue;
      const n = ez * nx + ex;
      if (visited[n]) continue;
      visited[n] = 1;
      parent[n] = cur;
      if (rawTicks[n]! < curLv) {
        levelTicks[n] = curLv;
        if (isSea[cur]) isSea[n] = 1;
        else lakeRoot[n] = lakeRoot[cur]! >= 0 ? lakeRoot[cur]! : cur;
      }
      heapPush(heap, n, levelTicks, rawTicks);
    }
  }
  return order.subarray(0, popped);
};

/** The lake nodes of every depression that reaches one of `seeds`. */
const depressionsOf = (grid: FloodGrid, seeds: readonly number[]): Uint8Array => {
  const { nx, nz, levelTicks, lakeRoot } = grid;
  const found = new Uint8Array(nx * nz);
  const queue = [...seeds];
  for (const at of queue) found[at] = 1;
  for (let head = 0; head < queue.length; head += 1) {
    const cur = queue[head]!;
    const [cx, cz] = [cur % nx, (cur / nx) | 0];
    for (const [dx, dz] of D8) {
      const [ex, ez] = [cx + dx, cz + dz];
      const n = ez * nx + ex;
      if (ex < 0 || ez < 0 || ex >= nx || ez >= nz || found[n] || lakeRoot[n]! < 0) continue;
      if (levelTicks[n] !== levelTicks[cur]) continue;
      found[n] = 1;
      queue.push(n);
    }
  }
  return found;
};

/**
 * Empties the lakes of `drained` down to sea level. Their ground carries the water it carried
 * before, and the outlet is cut as low as the water that reaches it, but never below the sea or
 * lake that it runs into, so that no stream rises.
 */
const drain = (grid: FloodGrid, order: Int32Array, drained: Uint8Array, seaTicks: number): void => {
  const { rawTicks, levelTicks, parent, lakeRoot, isSea } = grid;
  const flooded = (i: number) => drained[i] === 1 && rawTicks[i]! < seaTicks;
  // The level of the standing water downstream of each node; `order` starts downstream.
  const base = new Int32Array(rawTicks.length).fill(-0x40000000);
  for (const i of order) {
    const p = parent[i]!;
    if (p >= 0) base[i] = lakeRoot[p]! >= 0 || isSea[p] ? levelTicks[p]! : base[p]!;
    if (flooded(i)) {
      levelTicks[i] = seaTicks;
      lakeRoot[i] = p >= 0 && flooded(p) ? lakeRoot[p]! : i;
    } else if (drained[i]) {
      levelTicks[i] = Math.max(rawTicks[i]!, base[i]!);
      lakeRoot[i] = -1;
    }
  }
  for (let at = order.length - 1; at >= 0; at -= 1) {
    const i = order[at]!;
    const p = parent[i]!;
    if (p < 0 || isSea[p] || lakeRoot[p]! >= 0) continue;
    levelTicks[p] = Math.min(levelTicks[p]!, levelTicks[i]!);
  }
};

export const lakeAt = (summary: DrainageGrid, rootIndex: number): LakeSummary => {
  const rx = summary.originX + (rootIndex % summary.nx) * summary.stepBlocks;
  const rz = summary.originZ + ((rootIndex / summary.nx) | 0) * summary.stepBlocks;
  return Object.freeze({
    id: formatId(summary.terrainId, summary.seed, 'l', rx, rz),
    outletCell: Object.freeze({ x: rx, z: rz }),
    outletTile: Object.freeze(tileOfBlock(rx, rz, summary.tileBlocks)),
    levelTicks: summary.levelTicks[rootIndex]!,
    flowM2: summary.flowM2[rootIndex]!,
  });
};

/** Dries every lake but the depressions that reach one of `seeds`. */
const keepOnly = (grid: FloodGrid, seeds: readonly number[]): void => {
  const kept = depressionsOf(grid, seeds);
  for (let i = 0; i < kept.length; i += 1) if (!kept[i]) grid.lakeRoot[i] = -1;
};

/**
 * The candidate lake nodes that an author asked for: those inside a basin that retains water, and
 * those under the end of a river that runs into a lake. Only their depressions keep their water.
 */
const declaredSeeds = (
  grid: FloodGrid,
  terrain: NormalizedTerrain,
  seed: number,
  originX: number,
  originZ: number,
  stepBlocks: number,
  work?: TerrainWork,
): number[] => {
  const { nx, nz, lakeRoot } = grid;
  const seeds: number[] = [];
  for (let i = 0; i < nx * nz; i += 1) {
    if (lakeRoot[i]! < 0) continue;
    const x = originX + (i % nx) * stepBlocks;
    const z = originZ + ((i / nx) | 0) * stepBlocks;
    const local = contributors(candidates(terrain, x, z, work), x, z, seed, work);
    const retained = [terrain, ...local.map((sample) => sample.source.preset)].some((preset) =>
      preset.landforms.some(
        (lf) =>
          lf.kind === 'basin' && lf.retainWater && Math.hypot(x - lf.x, z - lf.z) < lf.radiusBlocks,
      ),
    );
    if (retained) seeds.push(i);
  }
  for (const river of terrain.rivers ?? []) {
    if (river.outlet !== 'lake') continue;
    const end = river.points.at(-1)!;
    const u = (end.x - originX) / stepBlocks;
    const v = (end.z - originZ) / stepBlocks;
    // The nodes that the ground under the end is interpolated from.
    for (const gz of [Math.floor(v), Math.ceil(v)]) {
      for (const gx of [Math.floor(u), Math.ceil(u)]) {
        const i = gz * nx + gx;
        if (gx >= 0 && gz >= 0 && gx < nx && gz < nz && lakeRoot[i]! >= 0) seeds.push(i);
      }
    }
  }
  return seeds;
};

/** Computes the deterministic bounded node-grid catchment summary. */
export const buildCatchmentSummary = (
  seed: number,
  terrain: NormalizedTerrain,
  edits: readonly RegionEdit[],
  work?: TerrainWork,
): CatchmentSummary => {
  const originX = terrain.minTx * terrain.tileBlocks;
  const originZ = terrain.minTz * terrain.tileBlocks;
  const spanX = (terrain.maxTx - terrain.minTx) * terrain.tileBlocks;
  const spanZ = (terrain.maxTz - terrain.minTz) * terrain.tileBlocks;
  let stepBlocks = Math.max(1, Math.round(16 / terrain.blockMeters));
  while (
    Math.ceil(spanX / stepBlocks) + 1 > MAX_NODE_DIM ||
    Math.ceil(spanZ / stepBlocks) + 1 > MAX_NODE_DIM
  ) {
    stepBlocks *= 2;
  }
  const nx = Math.ceil(spanX / stepBlocks) + 1;
  const nz = Math.ceil(spanZ / stepBlocks) + 1;
  const count = nx * nz;
  // Flood grid, order, mouths, flow and temporary drainage arrays.
  work?.charge(count, 0, 48 * count);
  const grid: FloodGrid = {
    nx,
    nz,
    rawTicks: new Int32Array(count),
    levelTicks: new Int32Array(count),
    parent: new Int32Array(count).fill(-1),
    lakeRoot: new Int32Array(count).fill(-1),
    isSea: new Uint8Array(count),
    visited: new Uint8Array(count),
  };
  for (let gz = 0; gz < nz; gz += 1) {
    for (let gx = 0; gx < nx; gx += 1) {
      const i = gz * nx + gx;
      if (dryAt(terrain, originX + gx * stepBlocks, originZ + gz * stepBlocks, seed, work))
        grid.visited[i] = 1;
      grid.rawTicks[i] = grid.levelTicks[i] = sampleBaseTicks(
        originX + gx * stepBlocks,
        originZ + gz * stepBlocks,
        seed,
        terrain,
        edits,
        1,
        work,
      );
    }
  }
  const order = runFlood(grid, seedEdges(grid, terrain.seaLevelTicks));
  const dryBasins = terrain.landforms.filter((lf) => lf.kind === 'basin' && !lf.retainWater);
  const seeds: number[] = [];
  for (let i = 0; i < count && dryBasins.length > 0; i += 1) {
    const x = originX + (i % nx) * stepBlocks;
    const z = originZ + ((i / nx) | 0) * stepBlocks;
    const inside = dryBasins.some((lf) => Math.hypot(x - lf.x, z - lf.z) < lf.radiusBlocks);
    if (inside && grid.lakeRoot[i]! >= 0) seeds.push(i);
  }
  if (seeds.length > 0) drain(grid, order, depressionsOf(grid, seeds), terrain.seaLevelTicks);
  if (terrain.waterPolicy)
    keepOnly(grid, declaredSeeds(grid, terrain, seed, originX, originZ, stepBlocks, work));
  // Flood order visits receivers first. Tributaries share one mouth up to
  // the next lake, open edge or sea, independently of tile traversal order.
  const mouths = new Int32Array(count);
  for (const i of order) {
    const p = grid.parent[i]!;
    mouths[i] = p < 0 || grid.isSea[i] || grid.lakeRoot[i]! >= 0 ? i : mouths[p]!;
  }
  const flowM2 = new Float64Array(count).fill((stepBlocks * terrain.blockMeters) ** 2);
  const roots = new Set<number>();
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const idx = order[i]!;
    if (grid.parent[idx]! >= 0) {
      flowM2[grid.parent[idx]!] = flowM2[grid.parent[idx]!]! + flowM2[idx]!;
    }
    if (grid.lakeRoot[idx]! >= 0) roots.add(grid.lakeRoot[idx]!);
  }

  const base = {
    ocean: oceanOf(
      terrain,
      seed,
      edits,
      (x, z) => sampleBaseTicks(x, z, seed, terrain, edits, 1, work),
      work,
    ),
    riverWidths: terrain.riverWidths,
    blockMeters: terrain.blockMeters,

    seed,
    terrainId: terrain.id,
    originX,
    originZ,
    stepBlocks,
    tileBlocks: terrain.tileBlocks,
    nx,
    nz,
    rawTicks: grid.rawTicks,
    levelTicks: grid.levelTicks,
    parent: grid.parent,
    mouths,
    lakeRoot: grid.lakeRoot,
    isSea: grid.isSea,
    flowM2,
    lakes: [] as readonly LakeSummary[],
  };
  base.lakes = Object.freeze([...roots].sort((a, b) => a - b).map((r) => lakeAt(base, r)));
  return Object.freeze({ ...base, ...streams(base, terrain, work) });
};
export function sampleBaseTicks(
  x: number,
  z: number,
  seed: number,
  terrain: NormalizedTerrain,
  edits: readonly RegionEdit[],
  step = 1,
  work?: TerrainWork,
) {
  let h = presetTicks(x, z, seed, terrain, step);
  if (terrain.sources?.length)
    h = Math.round(
      blendHeight(
        h,
        contributors(candidates(terrain, x, z, work), x, z, seed, work),
        terrain.seaLevelTicks,
      ),
    );
  for (const e of edits) {
    if (e.deltaTicks === 0) continue;
    const dist = Math.max(Math.abs(x - e.x), Math.abs(z - e.z));
    if (dist <= e.radiusBlocks) {
      h += Math.trunc((e.deltaTicks * (e.radiusBlocks + 1 - dist)) / (e.radiusBlocks + 1));
    }
  }
  return h;
}
