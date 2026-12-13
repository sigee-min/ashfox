import { deckCandidates, isPointOnBridgeDeck, type BridgeDeckFootprint } from './bridgeDeck';

interface BridgeDeckSpec {
  readonly at: readonly [number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
}

interface AlignBuildingGuard {
  readonly buildings: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

type Pt2 = readonly [number, number];

type Blocked = (pt: Pt2) => boolean;
const projectionMargin = 3.5;
const footprint = (plan: BridgeDeckSpec) => ({
  position: [plan.at[0], 0, plan.at[1]] as const,
  direction: plan.direction,
  span: plan.span,
  width: plan.width,
});
type IndexedPlan = BridgeDeckFootprint & { readonly plan: BridgeDeckSpec };
type Candidates = ReturnType<typeof deckCandidates<IndexedPlan>>;

const isPtClear = (pt: Pt2, guard?: AlignBuildingGuard): boolean => {
  if (!guard) return true;
  const half = guard.size * 0.5;
  const gx = Math.max(0, Math.min(guard.gridSize - 1, Math.round((pt[0] + half) / guard.cellSize)));
  const gz = Math.max(0, Math.min(guard.gridSize - 1, Math.round((pt[1] + half) / guard.cellSize)));
  return guard.buildings[gz * guard.gridSize + gx] === 0;
};

const projectPtToBridgeDeck = (pt: Pt2, near: Candidates, guard?: AlignBuildingGuard): Pt2 => {
  let bestPt = pt;
  let bestAcross = Infinity;
  for (const {
    value: { plan: b },
  } of near(pt[0], pt[1])) {
    const dx = pt[0] - b.at[0];
    const dz = pt[1] - b.at[1];
    const along = dx * b.direction[0] + dz * b.direction[1];
    const halfSpan = b.span * 0.5;
    if (Math.abs(along) > halfSpan + projectionMargin) continue;
    const across = Math.abs(-dx * b.direction[1] + dz * b.direction[0]);
    if (across > b.width * 0.5 + projectionMargin || across >= bestAcross) continue;
    bestAcross = across;
    const excess = Math.max(0, Math.abs(along) - halfSpan);
    const blend = excess <= 0 ? 1 : Math.max(0, 1 - excess / projectionMargin);
    const cx = b.at[0] + along * b.direction[0];
    const cz = b.at[1] + along * b.direction[1];
    const cand: Pt2 = [pt[0] * (1 - blend) + cx * blend, pt[1] * (1 - blend) + cz * blend];
    if (isPtClear(cand, guard)) bestPt = cand;
  }
  return bestPt;
};

const pickClearDeckEnd = (
  b: BridgeDeckSpec,
  sign: number,
  halfSpan: number,
  blocked: Blocked,
  guard?: AlignBuildingGuard,
): Pt2 | null => {
  for (const extra of [2, 1, 0]) {
    const pt: Pt2 = [
      Math.round(b.at[0] + b.direction[0] * sign * (halfSpan + extra)),
      Math.round(b.at[1] + b.direction[1] * sign * (halfSpan + extra)),
    ];
    if (!blocked(pt) && isPtClear(pt, guard)) return pt;
  }
  return null;
};

const findDeckHitSpan = (
  pts: readonly Pt2[],
  b: BridgeDeckSpec,
  halfSpan: number,
  halfW: number,
  blocked: Blocked,
): { readonly first: number; readonly last: number } | null => {
  let [first, last, hitsDeck] = [-1, -1, false];
  const { at, direction } = b;
  for (let i = 0; i < pts.length; i += 1) {
    const pt = pts[i]!;
    const dx = pt[0] - at[0];
    const dz = pt[1] - at[1];
    const along = Math.abs(dx * direction[0] + dz * direction[1]);
    const across = Math.abs(-dx * direction[1] + dz * direction[0]);
    if (along > halfSpan + 2.5 || across > halfW + 1.5) continue;
    if (blocked(pt)) continue;
    if (first < 0) first = i;
    last = i;
    if (along <= halfSpan + 1.5 && across <= halfW) hitsDeck = true;
  }
  return hitsDeck && first > 0 && last < pts.length - 1 ? { first, last } : null;
};

const guideThroughDeckEnds = (
  pts: readonly Pt2[],
  b: BridgeDeckSpec,
  blocked: Blocked,
  guard?: AlignBuildingGuard,
): readonly Pt2[] => {
  const span = findDeckHitSpan(pts, b, b.span * 0.5, b.width * 0.5 + 4.5, blocked);
  if (!span) return pts;
  const [prev, next] = [pts[span.first - 1]!, pts[span.last + 1]!];
  const signIn =
    (prev[0] - b.at[0]) * b.direction[0] + (prev[1] - b.at[1]) * b.direction[1] >= 0 ? 1 : -1;
  const half = b.span * 0.5;
  const endIn = pickClearDeckEnd(b, signIn, half, blocked, guard);
  const endOut = pickClearDeckEnd(b, -signIn, half, blocked, guard);
  if (!endIn || !endOut) return pts;
  const deckA: Pt2 = [
    b.at[0] + b.direction[0] * signIn * Math.max(0.5, half - 0.5),
    b.at[1] + b.direction[1] * signIn * Math.max(0.5, half - 0.5),
  ];
  const deckB: Pt2 = [
    b.at[0] - b.direction[0] * signIn * Math.max(0.5, half - 0.5),
    b.at[1] - b.direction[1] * signIn * Math.max(0.5, half - 0.5),
  ];
  const needIn = Math.hypot(prev[0] - endIn[0], prev[1] - endIn[1]) > 1.5;
  const needOut = Math.hypot(next[0] - endOut[0], next[1] - endOut[1]) > 1.5;
  return [
    ...pts.slice(0, span.first),
    ...(needIn ? [endIn] : []),
    deckA,
    b.at,
    deckB,
    ...(needOut ? [endOut] : []),
    ...pts.slice(span.last + 1),
  ];
};

const resampleAlignedBridgePts = (aligned: readonly Pt2[]): readonly Pt2[] => {
  const out: Pt2[] = [aligned[0]!];
  for (let i = 1; i < aligned.length; i += 1) {
    const a = out[out.length - 1]!;
    const b = aligned[i]!;
    const ds = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (ds < 0.35 && i < aligned.length - 1) continue;
    if (ds <= 1.6) {
      out.push(b);
      continue;
    }
    const steps = Math.ceil(ds / 1.25);
    for (let k = 1; k <= steps; k += 1) {
      const t = k / steps;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
};

/** Aligns polyline points over a bridge deck onto the straight deck centerline and resamples long transitions. */
export const straightenBridgeDeckPoints = (
  pts2d: readonly Pt2[],
  plans: readonly BridgeDeckSpec[],
  guard?: AlignBuildingGuard,
): readonly Pt2[] => {
  if (plans.length === 0) return pts2d;
  const near = deckCandidates(
    plans.map((plan) => ({ ...footprint(plan), plan })),
    projectionMargin,
  );
  let guided: readonly Pt2[] = pts2d.map((pt, i) =>
    i === 0 || i === pts2d.length - 1 ? pt : projectPtToBridgeDeck(pt, near, guard),
  );
  for (const b of plans) {
    const blocked: Blocked = ([x, z]) =>
      near(x, z).some(({ value }) => value.plan !== b && isPointOnBridgeDeck(value, x, z));
    guided = guideThroughDeckEnds(guided, b, blocked, guard);
  }
  return resampleAlignedBridgePts(guided);
};

/** Converts bridge plans into oriented deck footprints for road stamping exclusion. */
export const toDeckFootprints = (plans: readonly BridgeDeckSpec[]): BridgeDeckFootprint[] =>
  plans.map(footprint);
