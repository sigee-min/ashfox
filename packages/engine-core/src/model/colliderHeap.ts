import type { Vec3 } from './identity';
import {
  buildGroupGrid,
  forEachClusterNeighbor,
  reindexCluster,
  type BoxBounds,
  type SpatialGrid,
} from './colliderGrid';

export interface GreedyCluster {
  readonly box: BoxBounds;
  readonly boneGroup: string;
}

interface MinPairHeap {
  readonly w: number[];
  readonly a: number[];
  readonly b: number[];
  readonly va: number[];
  readonly vb: number[];
}

interface MergeState {
  readonly boxes: BoxBounds[];
  readonly vols: number[];
  readonly groups: string[];
  readonly alive: Uint8Array;
  readonly ver: Int32Array;
  readonly seenMark: Int32Array;
  readonly groupIds: Map<string, number[]>;
  readonly grids: Map<string, SpatialGrid>;
  queryStamp: number;
}

interface MergeContext {
  readonly state: MergeState;
  readonly heap: MinPairHeap;
  readonly pad: number;
  readonly maxWaste: number;
  mergesSinceCompact: number;
}

const MAX_HEAP_ENTRIES = 65_536;
const MAX_SCAN_WORK = 32_768;
const COMPACT_MERGE_INTERVAL = 256;

const aabbVol = (b: BoxBounds): number =>
  Math.max(1e-6, b.max[0] - b.min[0]) *
  Math.max(1e-6, b.max[1] - b.min[1]) *
  Math.max(1e-6, b.max[2] - b.min[2]);

const pairMergeWaste = (
  a: BoxBounds,
  b: BoxBounds,
  volA: number,
  volB: number,
  pad: number,
  maxWaste: number,
): number => {
  if (
    a.min[0] > b.max[0] + pad ||
    a.max[0] < b.min[0] - pad ||
    a.min[1] > b.max[1] + pad ||
    a.max[1] < b.min[1] - pad ||
    a.min[2] > b.max[2] + pad ||
    a.max[2] < b.min[2] - pad
  ) {
    return -1;
  }
  const dx = Math.max(1e-6, Math.max(a.max[0], b.max[0]) - Math.min(a.min[0], b.min[0]));
  const dy = Math.max(1e-6, Math.max(a.max[1], b.max[1]) - Math.min(a.min[1], b.min[1]));
  const dz = Math.max(1e-6, Math.max(a.max[2], b.max[2]) - Math.min(a.min[2], b.min[2]));
  const waste = (dx * dy * dz) / (volA + volB);
  return waste <= maxWaste + 1e-6 ? waste : -1;
};

const isBetterHeapEntry = (h: MinPairHeap, i: number, j: number): boolean => {
  const wi = h.w[i]!;
  const wj = h.w[j]!;
  if (wi !== wj) return wi < wj;
  const ai = h.a[i]!;
  const aj = h.a[j]!;
  if (ai !== aj) return ai < aj;
  return h.b[i]! < h.b[j]!;
};

const swapHeap = (h: MinPairHeap, i: number, j: number): void => {
  const tw = h.w[i]!;
  const ta = h.a[i]!;
  const tb = h.b[i]!;
  const tva = h.va[i]!;
  const tvb = h.vb[i]!;
  h.w[i] = h.w[j]!;
  h.a[i] = h.a[j]!;
  h.b[i] = h.b[j]!;
  h.va[i] = h.va[j]!;
  h.vb[i] = h.vb[j]!;
  h.w[j] = tw;
  h.a[j] = ta;
  h.b[j] = tb;
  h.va[j] = tva;
  h.vb[j] = tvb;
};

const siftUp = (h: MinPairHeap, start: number): void => {
  let i = start;
  while (i > 0) {
    const p = (i - 1) >> 1;
    if (!isBetterHeapEntry(h, i, p)) break;
    swapHeap(h, i, p);
    i = p;
  }
};

const siftDown = (h: MinPairHeap, start: number): void => {
  const n = h.w.length;
  let i = start;
  while (true) {
    let min = i;
    const l = i * 2 + 1;
    const r = l + 1;
    if (l < n && isBetterHeapEntry(h, l, min)) min = l;
    if (r < n && isBetterHeapEntry(h, r, min)) min = r;
    if (min === i) break;
    swapHeap(h, i, min);
    i = min;
  }
};

const appendHeapRaw = (
  h: MinPairHeap,
  w: number,
  a: number,
  b: number,
  va: number,
  vb: number,
): void => {
  if (h.w.length >= MAX_HEAP_ENTRIES) return;
  h.w.push(w);
  h.a.push(a);
  h.b.push(b);
  h.va.push(va);
  h.vb.push(vb);
};

const compactHeap = (h: MinPairHeap, state: MergeState): void => {
  let dst = 0;
  for (let i = 0; i < h.w.length; i += 1) {
    const a = h.a[i]!;
    const b = h.b[i]!;
    if (!state.alive[a] || !state.alive[b]) continue;
    if (state.ver[a] !== h.va[i] || state.ver[b] !== h.vb[i]) continue;
    if (dst !== i) {
      h.w[dst] = h.w[i]!;
      h.a[dst] = a;
      h.b[dst] = b;
      h.va[dst] = h.va[i]!;
      h.vb[dst] = h.vb[i]!;
    }
    dst += 1;
  }
  h.w.length = dst;
  h.a.length = dst;
  h.b.length = dst;
  h.va.length = dst;
  h.vb.length = dst;
  for (let i = (dst >> 1) - 1; i >= 0; i -= 1) siftDown(h, i);
};

const pushHeapBounded = (
  ctx: MergeContext,
  w: number,
  a: number,
  b: number,
  va: number,
  vb: number,
): void => {
  const { heap: h, state } = ctx;
  if (h.w.length >= MAX_HEAP_ENTRIES) {
    if (ctx.mergesSinceCompact < COMPACT_MERGE_INTERVAL) return;
    compactHeap(h, state);
    ctx.mergesSinceCompact = 0;
    if (h.w.length >= MAX_HEAP_ENTRIES) return;
  }
  appendHeapRaw(h, w, a, b, va, vb);
  siftUp(h, h.w.length - 1);
};

const popHeap = (h: MinPairHeap): { a: number; b: number; va: number; vb: number } => {
  const top = { a: h.a[0]!, b: h.b[0]!, va: h.va[0]!, vb: h.vb[0]! };
  const last = h.w.length - 1;
  if (last > 0) swapHeap(h, 0, last);
  h.w.pop();
  h.a.pop();
  h.b.pop();
  h.va.pop();
  h.vb.pop();
  if (h.w.length > 1) siftDown(h, 0);
  return top;
};

const tryPushPair = (
  ctx: MergeContext,
  a: number,
  k: number,
  va: number,
  rawAppend: boolean,
): void => {
  const { state, pad, maxWaste } = ctx;
  const w = pairMergeWaste(
    state.boxes[a]!,
    state.boxes[k]!,
    state.vols[a]!,
    state.vols[k]!,
    pad,
    maxWaste,
  );
  if (w < 0) return;
  const vk = state.ver[k]!;
  const lo = a < k ? a : k;
  const hi = a < k ? k : a;
  const vlo = a < k ? va : vk;
  const vhi = a < k ? vk : va;
  if (rawAppend) appendHeapRaw(ctx.heap, w, lo, hi, vlo, vhi);
  else pushHeapBounded(ctx, w, lo, hi, vlo, vhi);
};

const scanClusterNeighbors = (
  ctx: MergeContext,
  grid: SpatialGrid,
  a: number,
  limit: number,
  rawAppend: boolean,
): void => {
  const { state, pad } = ctx;
  state.queryStamp += 1;
  const va = state.ver[a]!;
  forEachClusterNeighbor(
    grid,
    state.boxes,
    state.alive,
    state.seenMark,
    state.queryStamp,
    a,
    pad,
    limit,
    (k) => tryPushPair(ctx, a, k, va, rawAppend),
  );
};

const seedAllGroups = (ctx: MergeContext, totalCount: number): void => {
  const { state, pad } = ctx;
  const maxScan = Math.max(2, Math.floor(MAX_SCAN_WORK / Math.max(1, totalCount)));
  for (const [group, ids] of state.groupIds) {
    const grid = buildGroupGrid(state.boxes, ids, pad, totalCount);
    state.grids.set(group, grid);
    for (const id of ids) {
      if (ctx.heap.w.length >= MAX_HEAP_ENTRIES) break;
      scanClusterNeighbors(ctx, grid, id, maxScan, true);
    }
  }
  const h = ctx.heap;
  for (let i = (h.w.length >> 1) - 1; i >= 0; i -= 1) siftDown(h, i);
};

const commitClusterMerge = (
  ctx: MergeContext,
  a: number,
  b: number,
  mergedBox: BoxBounds,
  aliveCount: number,
): void => {
  const { state } = ctx;
  const oldBoxA = state.boxes[a]!;
  state.boxes[a] = mergedBox;
  state.vols[a] = aabbVol(mergedBox);
  state.alive[b] = 0;
  state.ver[a] = (state.ver[a] ?? 0) + 1;
  ctx.mergesSinceCompact += 1;
  const grid = state.grids.get(state.groups[a]!)!;
  reindexCluster(grid, state.boxes, a, oldBoxA, mergedBox);
  const limit = Math.max(4, Math.floor(MAX_SCAN_WORK / Math.max(1, aliveCount)));
  scanClusterNeighbors(ctx, grid, a, limit, false);
};

const buildMergeState = (work: readonly GreedyCluster[]): MergeState => {
  const n = work.length;
  const boxes = work.map((c) => c.box);
  const vols = boxes.map(aabbVol);
  const groups = work.map((c) => c.boneGroup);
  const alive = new Uint8Array(n).fill(1);
  const ver = new Int32Array(n);
  const seenMark = new Int32Array(n);
  const groupIds = new Map<string, number[]>();
  for (let i = 0; i < n; i += 1) {
    const g = groups[i]!;
    const list = groupIds.get(g);
    if (list) list.push(i);
    else groupIds.set(g, [i]);
  }
  return {
    boxes,
    vols,
    groups,
    alive,
    ver,
    seenMark,
    groupIds,
    grids: new Map(),
    queryStamp: 0,
  };
};

export const runGreedyMergePass = (
  work: readonly GreedyCluster[],
  probes: readonly Vec3[],
  pad: number,
  maxWaste: number,
  targetLimit: number,
  sealsProbe: (u: BoxBounds, a: BoxBounds, b: BoxBounds, probes: readonly Vec3[]) => boolean,
  unionTwo: (a: BoxBounds, b: BoxBounds) => BoxBounds,
): GreedyCluster[] => {
  if (work.length <= targetLimit) return [...work];
  const state = buildMergeState(work);
  const heap: MinPairHeap = { w: [], a: [], b: [], va: [], vb: [] };
  const ctx: MergeContext = {
    state,
    heap,
    pad,
    maxWaste,
    mergesSinceCompact: 0,
  };
  let aliveCount = work.length;
  seedAllGroups(ctx, work.length);
  while (aliveCount > targetLimit && heap.w.length > 0) {
    const top = popHeap(heap);
    if (!state.alive[top.a] || !state.alive[top.b]) continue;
    if (state.ver[top.a] !== top.va || state.ver[top.b] !== top.vb) continue;
    const boxA = state.boxes[top.a]!;
    const boxB = state.boxes[top.b]!;
    const merged = unionTwo(boxA, boxB);
    if (probes.length > 0 && sealsProbe(merged, boxA, boxB, probes)) continue;
    aliveCount -= 1;
    commitClusterMerge(ctx, top.a, top.b, merged, aliveCount);
  }
  const out: GreedyCluster[] = [];
  for (let i = 0; i < work.length; i += 1) {
    if (state.alive[i]) out.push({ box: state.boxes[i]!, boneGroup: state.groups[i]! });
  }
  return out;
};
