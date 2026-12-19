import type { ExpressionPlacement } from '../../model/expression';
import type { Vec3 } from '../../model/identity';
import type { JointBinding } from '../../model/joint';

export interface AuditObb {
  readonly jointRole?: JointBinding['role'];
  readonly nodeId: string;
  readonly parentId: string | null;
  readonly primKind?: 'cube' | 'plane' | 'taper' | 'wedge' | 'cylinder';
  readonly center: Vec3;
  readonly half: Vec3;
  readonly ax: Vec3;
  readonly ay: Vec3;
  readonly az: Vec3;
  readonly corners: readonly Vec3[];
  readonly aabbMin: Vec3;
  readonly aabbMax: Vec3;
  readonly volume: number;
  readonly angled: boolean;
  readonly isPlane: boolean;
  readonly solidPlane: boolean;
  readonly opaque: boolean;
  readonly solidOccluder?: boolean;
  readonly primRotation?: Vec3;
  readonly isExpression?: boolean;
  readonly expressionPlacement?: ExpressionPlacement;
}

interface AxisProjection {
  readonly sweepAxis: 0 | 1 | 2;
  readonly order: Readonly<Int32Array>;
  readonly sortedMin: Readonly<Float64Array>;
  readonly maxByStart: Readonly<Float64Array>;
  readonly prefixMax: Readonly<Float64Array>;
  readonly sortedEnds: Readonly<Float64Array>;
}

export interface ObbBroadPhase {
  readonly obbs: readonly AuditObb[];
  readonly projections: readonly [AxisProjection, AxisProjection, AxisProjection];
}

const OTHER_AXES: readonly (readonly [0 | 1 | 2, 0 | 1 | 2])[] = [
  [1, 2],
  [2, 0],
  [0, 1],
];

const BROAD_PHASE_EPS = 1e-9;

const buildProjection = (obbs: readonly AuditObb[], sweepAxis: 0 | 1 | 2): AxisProjection => {
  const n = obbs.length;
  const order = new Int32Array(n);
  for (let i = 0; i < n; i += 1) order[i] = i;
  order.sort((a, b) => obbs[a]!.aabbMin[sweepAxis] - obbs[b]!.aabbMin[sweepAxis] || a - b);
  const sortedMin = new Float64Array(n);
  const maxByStart = new Float64Array(n);
  const prefixMax = new Float64Array(n);
  let runningMax = -Infinity;
  for (let p = 0; p < n; p += 1) {
    const obb = obbs[order[p]!]!;
    const lo = obb.aabbMin[sweepAxis];
    const hi = obb.aabbMax[sweepAxis];
    sortedMin[p] = lo;
    maxByStart[p] = hi;
    if (hi > runningMax) runningMax = hi;
    prefixMax[p] = runningMax;
  }
  return {
    sweepAxis,
    order,
    sortedMin,
    maxByStart,
    prefixMax,
    sortedEnds: maxByStart.slice().sort(),
  };
};

/** Build all three axis projections once for the margins and boxes of rest-OBB audit queries. */
export const buildObbBroadPhase = (obbs: readonly AuditObb[]): ObbBroadPhase => ({
  obbs,
  projections: [buildProjection(obbs, 0), buildProjection(obbs, 1), buildProjection(obbs, 2)],
});

// Count projected overlaps in linear time without visiting the pairs. For each end,
// subtract the starts belonging to that interval and the intervals ending earlier.
const projectedPairCount = ({ sortedMin, sortedEnds }: AxisProjection, eps: number): number => {
  let start = 0;
  let pairs = 0;
  for (let end = 0; end < sortedEnds.length; end += 1) {
    const limit = sortedEnds[end]! + eps;
    while (start < sortedMin.length && sortedMin[start]! <= limit) start += 1;
    pairs += start - end - 1;
  }
  return pairs;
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

/** Visit every unordered candidate pair whose AABBs overlap within `margin` on all three axes. */
export const forEachCandidatePair = (
  index: ObbBroadPhase,
  margin: number,
  visit: (idxA: number, idxB: number) => void,
  eligible?: Uint8Array,
): void => {
  const { obbs } = index;
  if (obbs.length <= 1) return;
  const eps = margin + BROAD_PHASE_EPS;
  let projection = index.projections[0];
  let bestCount = projectedPairCount(projection, eps);
  for (const candidate of index.projections.slice(1)) {
    const count = projectedPairCount(candidate, eps);
    if (count < bestCount) {
      projection = candidate;
      bestCount = count;
    }
  }
  const { sweepAxis, order, sortedMin, maxByStart } = projection;
  const [o1, o2] = OTHER_AXES[sweepAxis]!;
  for (let i = 0; i < obbs.length; i += 1) {
    const idxA = order[i]!;
    if (eligible && eligible[idxA] === 0) continue;
    const a = obbs[idxA]!;
    const limit = maxByStart[i]! + eps;
    for (let j = i + 1; j < obbs.length; j += 1) {
      if (sortedMin[j]! > limit) break;
      const idxB = order[j]!;
      if (eligible && eligible[idxB] === 0) continue;
      const b = obbs[idxB]!;
      if (otherAxesOverlap(a.aabbMin, a.aabbMax, b.aabbMin, b.aabbMax, o1, o2, eps)) {
        visit(idxA, idxB);
      }
    }
  }
};

const partitionPoint = (
  sorted: Readonly<Float64Array>,
  before: (value: number) => boolean,
): number => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (before(sorted[mid]!)) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

/** Visit every indexed OBB whose AABB overlaps `[min, max]` expanded by `margin`. */
export const forEachBoxCandidate = (
  index: ObbBroadPhase,
  min: Vec3,
  max: Vec3,
  margin: number,
  visit: (idx: number) => void,
): void => {
  const { obbs } = index;
  if (obbs.length === 0) return;
  const eps = margin + BROAD_PHASE_EPS;
  // The prefix-max range bounds the backwards scan; pick the shortest such range.
  let best = index.projections[0];
  let first = partitionPoint(best.prefixMax, (v) => v < min[best.sweepAxis] - eps);
  let end = partitionPoint(best.sortedMin, (v) => v <= max[best.sweepAxis] + eps);
  for (const projection of index.projections.slice(1)) {
    const pf = partitionPoint(projection.prefixMax, (v) => v < min[projection.sweepAxis] - eps);
    const pe = partitionPoint(projection.sortedMin, (v) => v <= max[projection.sweepAxis] + eps);
    if (pe - pf < end - first) {
      best = projection;
      first = pf;
      end = pe;
    }
  }
  const { sweepAxis, order, maxByStart } = best;
  const [o1, o2] = OTHER_AXES[sweepAxis]!;
  const queryMin = min[sweepAxis] - eps;
  for (let p = end - 1; p >= first; p -= 1) {
    if (maxByStart[p]! < queryMin) continue;
    const idx = order[p]!;
    const b = obbs[idx]!;
    if (otherAxesOverlap(min, max, b.aabbMin, b.aabbMax, o1, o2, eps)) visit(idx);
  }
};
