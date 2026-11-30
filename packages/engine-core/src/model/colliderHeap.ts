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
  readonly groupIds: Map<string, number[]>;
}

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

const pushHeap = (
  h: MinPairHeap,
  w: number,
  a: number,
  b: number,
  va: number,
  vb: number,
): void => {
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

const seedGroupPairs = (
  h: MinPairHeap,
  ids: number[],
  state: MergeState,
  pad: number,
  maxWaste: number,
): void => {
  ids.sort((ia, ib) => state.boxes[ia]!.min[0] - state.boxes[ib]!.min[0]);
  for (let p = 0; p < ids.length; p += 1) {
    const ia = ids[p]!;
    const a = state.boxes[ia]!;
    const limitX = a.max[0] + pad;
    for (let q = p + 1; q < ids.length; q += 1) {
      const ib = ids[q]!;
      const b = state.boxes[ib]!;
      if (b.min[0] > limitX) break;
      const w = pairMergeWaste(a, b, state.vols[ia]!, state.vols[ib]!, pad, maxWaste);
      if (w >= 0) appendHeapRaw(h, w, Math.min(ia, ib), Math.max(ia, ib), 0, 0);
    }
  }
};

const seedAllGroups = (h: MinPairHeap, state: MergeState, pad: number, maxWaste: number): void => {
  for (const ids of state.groupIds.values()) {
    seedGroupPairs(h, ids, state, pad, maxWaste);
  }
  for (let i = (h.w.length >> 1) - 1; i >= 0; i -= 1) siftDown(h, i);
};

const commitClusterMerge = (
  a: number,
  b: number,
  mergedBox: BoxBounds,
  state: MergeState,
  h: MinPairHeap,
  pad: number,
  maxWaste: number,
): void => {
  state.boxes[a] = mergedBox;
  state.vols[a] = aabbVol(mergedBox);
  state.alive[b] = 0;
  state.ver[a] = (state.ver[a] ?? 0) + 1;
  const ids = state.groupIds.get(state.groups[a]!)!;
  const pos = ids.indexOf(b);
  if (pos >= 0) {
    ids[pos] = ids[ids.length - 1]!;
    ids.pop();
  }
  const va = state.ver[a]!;
  for (const k of ids) {
    if (k === a) continue;
    const w = pairMergeWaste(
      mergedBox,
      state.boxes[k]!,
      state.vols[a]!,
      state.vols[k]!,
      pad,
      maxWaste,
    );
    if (w >= 0) pushHeap(h, w, a, k, va, state.ver[k]!);
  }
};

const buildMergeState = (work: readonly GreedyCluster[]): MergeState => {
  const n = work.length;
  const boxes = work.map((c) => c.box);
  const vols = boxes.map(aabbVol);
  const groups = work.map((c) => c.boneGroup);
  const alive = new Uint8Array(n).fill(1);
  const ver = new Int32Array(n);
  const groupIds = new Map<string, number[]>();
  for (let i = 0; i < n; i += 1) {
    const g = groups[i]!;
    const list = groupIds.get(g);
    if (list) list.push(i);
    else groupIds.set(g, [i]);
  }
  return { boxes, vols, groups, alive, ver, groupIds };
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
  const h: MinPairHeap = { w: [], a: [], b: [], va: [], vb: [] };
  const aliveRef = { count: work.length };
  seedAllGroups(h, state, pad, maxWaste);
  while (aliveRef.count > targetLimit && h.w.length > 0) {
    const top = popHeap(h);
    if (!state.alive[top.a] || !state.alive[top.b]) continue;
    if (state.ver[top.a] !== top.va || state.ver[top.b] !== top.vb) continue;
    const boxA = state.boxes[top.a]!;
    const boxB = state.boxes[top.b]!;
    const merged = unionTwo(boxA, boxB);
    if (probes.length > 0 && sealsProbe(merged, boxA, boxB, probes)) continue;
    commitClusterMerge(top.a, top.b, merged, state, h, pad, maxWaste);
    aliveRef.count -= 1;
  }
  const out: GreedyCluster[] = [];
  for (let i = 0; i < work.length; i += 1) {
    if (state.alive[i]) out.push({ box: state.boxes[i]!, boneGroup: state.groups[i]! });
  }
  return out;
};
