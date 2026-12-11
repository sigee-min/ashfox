import type { Vec3 } from '../../model/identity';
import type { AuditObb } from './primObb';

export interface ObbBroadPhase {
  readonly obbs: readonly AuditObb[];
  readonly sweepAxis: 0 | 1 | 2;
  readonly order: Readonly<Int32Array>;
  readonly sortedMin: Readonly<Float64Array>;
  readonly sortedMax: Readonly<Float64Array>;
  readonly prefixMax: Readonly<Float64Array>;
}

const OTHER_AXES: readonly (readonly [0 | 1 | 2, 0 | 1 | 2])[] = [
  [1, 2],
  [2, 0],
  [0, 1],
];

const BROAD_PHASE_EPS = 1e-9;

const axisSpread = (obbs: readonly AuditObb[], axis: 0 | 1 | 2): number => {
  const n = obbs.length;
  let sumCenter = 0;
  let sumSize = 0;
  for (let i = 0; i < n; i += 1) {
    const o = obbs[i]!;
    sumCenter += o.center[axis];
    sumSize += o.aabbMax[axis] - o.aabbMin[axis];
  }
  const meanCenter = sumCenter / n;
  let varianceSum = 0;
  for (let i = 0; i < n; i += 1) {
    const delta = obbs[i]!.center[axis] - meanCenter;
    varianceSum += delta * delta;
  }
  const avgSize = sumSize / n;
  return varianceSum / n / Math.max(avgSize * avgSize, 1e-6);
};

const selectSweepAxis = (obbs: readonly AuditObb[]): 0 | 1 | 2 => {
  if (obbs.length <= 1) return 0;
  const s0 = axisSpread(obbs, 0);
  const s1 = axisSpread(obbs, 1);
  const s2 = axisSpread(obbs, 2);
  if (s1 > s0 && s1 >= s2) return 1;
  if (s2 > s0 && s2 > s1) return 2;
  return 0;
};

/** Build a read-only axis-sorted sweep broad-phase index shared across rest-OBB audit queries. */
export const buildObbBroadPhase = (obbs: readonly AuditObb[]): ObbBroadPhase => {
  const n = obbs.length;
  const sweepAxis = selectSweepAxis(obbs);
  const order = new Int32Array(n);
  for (let i = 0; i < n; i += 1) order[i] = i;
  order.sort((a, b) => obbs[a]!.aabbMin[sweepAxis] - obbs[b]!.aabbMin[sweepAxis] || a - b);
  const sortedMin = new Float64Array(n);
  const sortedMax = new Float64Array(n);
  const prefixMax = new Float64Array(n);
  let runningMax = -Infinity;
  for (let p = 0; p < n; p += 1) {
    const obb = obbs[order[p]!]!;
    const lo = obb.aabbMin[sweepAxis];
    const hi = obb.aabbMax[sweepAxis];
    sortedMin[p] = lo;
    sortedMax[p] = hi;
    if (hi > runningMax) runningMax = hi;
    prefixMax[p] = runningMax;
  }
  return { obbs, sweepAxis, order, sortedMin, sortedMax, prefixMax };
};

const otherAxesOverlap = (
  aMin: Vec3,
  aMax: Vec3,
  bMin: Vec3,
  bMax: Vec3,
  o1: 0 | 1 | 2,
  o2: 0 | 1 | 2,
  eps: number,
): boolean =>
  aMax[o1] + eps >= bMin[o1] &&
  bMax[o1] + eps >= aMin[o1] &&
  aMax[o2] + eps >= bMin[o2] &&
  bMax[o2] + eps >= aMin[o2];

const scanCandidatesFrom = (
  index: ObbBroadPhase,
  startPos: number,
  idxA: number,
  o1: 0 | 1 | 2,
  o2: 0 | 1 | 2,
  eps: number,
  visit: (idxA: number, idxB: number) => void,
  eligible?: Uint8Array,
): void => {
  const { obbs, order, sortedMin, sortedMax } = index;
  const a = obbs[idxA]!;
  const limit = sortedMax[startPos]! + eps;
  for (let j = startPos + 1; j < obbs.length; j += 1) {
    if (sortedMin[j]! > limit) break;
    const idxB = order[j]!;
    if (eligible && eligible[idxB] === 0) continue;
    const b = obbs[idxB]!;
    if (otherAxesOverlap(a.aabbMin, a.aabbMax, b.aabbMin, b.aabbMax, o1, o2, eps)) {
      visit(idxA, idxB);
    }
  }
};

/** Visit every unordered candidate pair whose AABBs overlap within `margin` on all three axes. */
export const forEachCandidatePair = (
  index: ObbBroadPhase,
  margin: number,
  visit: (idxA: number, idxB: number) => void,
  eligible?: Uint8Array,
): void => {
  const { obbs, sweepAxis, order } = index;
  if (obbs.length <= 1) return;
  const [o1, o2] = OTHER_AXES[sweepAxis]!;
  const eps = margin + BROAD_PHASE_EPS;
  for (let i = 0; i < obbs.length; i += 1) {
    const idxA = order[i]!;
    if (eligible && eligible[idxA] === 0) continue;
    scanCandidatesFrom(index, i, idxA, o1, o2, eps, visit, eligible);
  }
};

const upperBound = (sorted: Readonly<Float64Array>, limit: number): number => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid]! <= limit) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
};

/** Visit every indexed OBB whose AABB overlaps `[min, max]` expanded by `margin`. */
export const forEachBoxCandidate = (
  index: ObbBroadPhase,
  min: Vec3,
  max: Vec3,
  margin: number,
  visit: (idx: number) => void,
): void => {
  const { obbs, sweepAxis, order, sortedMin, sortedMax, prefixMax } = index;
  if (obbs.length === 0) return;
  const eps = margin + BROAD_PHASE_EPS;
  const [o1, o2] = OTHER_AXES[sweepAxis]!;
  const queryMin = min[sweepAxis] - eps;
  const hi = upperBound(sortedMin, max[sweepAxis] + eps);
  for (let p = hi; p >= 0; p -= 1) {
    if (prefixMax[p]! < queryMin) break;
    if (sortedMax[p]! < queryMin) continue;
    const idx = order[p]!;
    const b = obbs[idx]!;
    if (otherAxesOverlap(min, max, b.aabbMin, b.aabbMax, o1, o2, eps)) visit(idx);
  }
};
