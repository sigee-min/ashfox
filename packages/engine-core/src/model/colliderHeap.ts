import type { Vec3 } from './identity';

interface BoxBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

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
  readonly prev: Int32Array;
  readonly next: Int32Array;
  readonly groupIds: Map<string, number[]>;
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

const compareClusterOrder = (boxes: readonly BoxBounds[], ia: number, ib: number): number => {
  const a = boxes[ia]!;
  const b = boxes[ib]!;
  return a.min[0] - b.min[0] || a.min[1] - b.min[1] || a.min[2] - b.min[2] || ia - ib;
};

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
    if (h.w[i]! >= h.w[p]!) break;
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
    if (l < n && h.w[l]! < h.w[min]!) min = l;
    if (r < n && h.w[r]! < h.w[min]!) min = r;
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

const linkGroup = (ids: readonly number[], state: MergeState): void => {
  for (let p = 0; p < ids.length; p += 1) {
    const id = ids[p]!;
    state.prev[id] = p > 0 ? ids[p - 1]! : -1;
    state.next[id] = p + 1 < ids.length ? ids[p + 1]! : -1;
  }
};

const unlinkCluster = (state: MergeState, id: number): void => {
  const p = state.prev[id]!;
  const nx = state.next[id]!;
  if (p >= 0) state.next[p] = nx;
  if (nx >= 0) state.prev[nx] = p;
  state.prev[id] = -1;
  state.next[id] = -1;
};

const seedGroupPairs = (ctx: MergeContext, ids: number[], maxScan: number): void => {
  const { state, heap: h, pad, maxWaste } = ctx;
  ids.sort((ia, ib) => compareClusterOrder(state.boxes, ia, ib));
  linkGroup(ids, state);
  for (let p = 0; p < ids.length; p += 1) {
    const ia = ids[p]!;
    const a = state.boxes[ia]!;
    const limitX = a.max[0] + pad;
    const end = Math.min(ids.length, p + 1 + maxScan);
    for (let q = p + 1; q < end; q += 1) {
      if (h.w.length >= MAX_HEAP_ENTRIES) return;
      const ib = ids[q]!;
      const b = state.boxes[ib]!;
      if (b.min[0] > limitX) break;
      const w = pairMergeWaste(a, b, state.vols[ia]!, state.vols[ib]!, pad, maxWaste);
      if (w >= 0) appendHeapRaw(h, w, Math.min(ia, ib), Math.max(ia, ib), 0, 0);
    }
  }
};

const seedAllGroups = (ctx: MergeContext, totalCount: number): void => {
  const maxScan = Math.max(1, Math.floor(MAX_SCAN_WORK / Math.max(1, totalCount)));
  for (const ids of ctx.state.groupIds.values()) {
    seedGroupPairs(ctx, ids, maxScan);
  }
  const h = ctx.heap;
  for (let i = (h.w.length >> 1) - 1; i >= 0; i -= 1) siftDown(h, i);
};

const scanNeighbors = (ctx: MergeContext, a: number, dir: Int32Array, limit: number): void => {
  const { state, pad, maxWaste } = ctx;
  const boxA = state.boxes[a]!;
  const volA = state.vols[a]!;
  const va = state.ver[a]!;
  for (let k = dir[a]!, steps = 0; k >= 0 && steps < limit; k = dir[k]!, steps += 1) {
    const w = pairMergeWaste(boxA, state.boxes[k]!, volA, state.vols[k]!, pad, maxWaste);
    if (w >= 0) pushHeapBounded(ctx, w, a, k, va, state.ver[k]!);
  }
};

const commitClusterMerge = (
  ctx: MergeContext,
  a: number,
  b: number,
  mergedBox: BoxBounds,
  aliveCount: number,
): void => {
  const { state } = ctx;
  state.boxes[a] = mergedBox;
  state.vols[a] = aabbVol(mergedBox);
  state.alive[b] = 0;
  state.ver[a] = (state.ver[a] ?? 0) + 1;
  unlinkCluster(state, b);
  ctx.mergesSinceCompact += 1;
  const limit = Math.max(2, Math.floor(MAX_SCAN_WORK / Math.max(1, aliveCount)));
  scanNeighbors(ctx, a, state.prev, limit);
  scanNeighbors(ctx, a, state.next, limit);
};

const buildMergeState = (work: readonly GreedyCluster[]): MergeState => {
  const n = work.length;
  const boxes = work.map((c) => c.box);
  const vols = boxes.map(aabbVol);
  const groups = work.map((c) => c.boneGroup);
  const alive = new Uint8Array(n).fill(1);
  const ver = new Int32Array(n);
  const prev = new Int32Array(n).fill(-1);
  const next = new Int32Array(n).fill(-1);
  const groupIds = new Map<string, number[]>();
  for (let i = 0; i < n; i += 1) {
    const g = groups[i]!;
    const list = groupIds.get(g);
    if (list) list.push(i);
    else groupIds.set(g, [i]);
  }
  return { boxes, vols, groups, alive, ver, prev, next, groupIds };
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
  const ctx: MergeContext = { state, heap, pad, maxWaste, mergesSinceCompact: 0 };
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
