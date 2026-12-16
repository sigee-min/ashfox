import { deckCandidates, isPointOnBridgeDeck, type BridgeDeckFootprint } from './bridgeDeck';

interface BridgeDeckSpec {
  readonly at: readonly [number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
}

interface AlignBuildingGuard {
  readonly buildings: Uint8Array;
  readonly riverMask?: Float32Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

type Pt2 = readonly [number, number];

type Blocked = (pt: Pt2) => boolean;
const projectionMargin = 3.5;
const crossingMargin = 4.5;
const edgeMargin = 1.5;
const footprint = (plan: BridgeDeckSpec) => ({
  position: [plan.at[0], 0, plan.at[1]] as const,
  direction: plan.direction,
  span: plan.span,
  width: plan.width,
});
type IndexedPlan = BridgeDeckFootprint & { readonly plan: BridgeDeckSpec };
type Candidates = ReturnType<typeof deckCandidates<IndexedPlan>>;

const isDryBankPt = (gx: number, gz: number, guard: AlignBuildingGuard): boolean => {
  if (!guard.riverMask) return true;
  for (let dz = -1; dz <= 1; dz += 1) {
    const nz = gz + dz;
    if (nz < 0 || nz >= guard.gridSize) continue;
    for (let dx = -1; dx <= 1; dx += 1) {
      const nx = gx + dx;
      if (nx < 0 || nx >= guard.gridSize) continue;
      if ((guard.riverMask[nz * guard.gridSize + nx] ?? 0) >= 0.22) return false;
    }
  }
  return true;
};

const isPtClear = (pt: Pt2, guard?: AlignBuildingGuard, avoidRiver = false): boolean => {
  if (!guard) return true;
  const half = guard.size * 0.5;
  const gx = Math.max(0, Math.min(guard.gridSize - 1, Math.round((pt[0] + half) / guard.cellSize)));
  const gz = Math.max(0, Math.min(guard.gridSize - 1, Math.round((pt[1] + half) / guard.cellSize)));
  return (
    guard.buildings[gz * guard.gridSize + gx] === 0 && (!avoidRiver || isDryBankPt(gx, gz, guard))
  );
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
    if (!blocked(pt) && isPtClear(pt, guard, true)) return pt;
  }
  return null;
};

interface Edit {
  readonly last: number;
  readonly points: readonly Pt2[];
}

// An edit occupies its first original slot. Both ends are indexed so adjacent
// crossings see the current neighbours even when plans arrive in reverse order.
interface Route {
  readonly points: readonly Pt2[];
  readonly edits: Map<number, Edit>;
  readonly starts: Map<number, number>;
  readonly removed: Uint8Array;
  readonly candidates: Set<number>[];
  readonly near: Candidates;
}

const indexPoint = (route: Route, pt: Pt2, slot: number, after: number) => {
  for (const { order } of route.near(pt[0], pt[1])) {
    if (order > after) route.candidates[order]!.add(slot);
  }
};

interface Hit {
  readonly slot: number;
  readonly offset: number;
}

const inspectCandidates = (
  route: Route,
  order: number,
  inspect: (pt: Pt2, slot: number, offset: number) => void,
) => {
  for (const slot of [...route.candidates[order]!].sort((a, b) => a - b)) {
    if (route.removed[slot]) continue;
    const edit = route.edits.get(slot);
    if (edit) edit.points.forEach((pt, offset) => inspect(pt, slot, offset));
    else inspect(route.points[slot]!, slot, 0);
  }
};

interface Crossing {
  readonly first: Hit;
  readonly last: Hit;
}

// Candidate slots omit distant points. An earlier edit can also span many
// original slots, so adjacency must follow the current route.
const follows = (route: Route, last: Hit, slot: number, offset: number): boolean => {
  if (slot === last.slot) return offset === last.offset + 1;
  const edit = route.edits.get(last.slot);
  return (
    offset === 0 &&
    slot === (edit?.last ?? last.slot) + 1 &&
    last.offset === (edit?.points.length ?? 1) - 1
  );
};

const beforeHit = (route: Route, hit: Hit) => {
  const before = route.starts.get(hit.slot - 1) ?? hit.slot - 1;
  return hit.offset > 0
    ? route.edits.get(hit.slot)!.points[hit.offset - 1]
    : (route.edits.get(before)?.points.at(-1) ?? route.points[before]);
};

const afterHit = (route: Route, hit: Hit) => {
  const edit = route.edits.get(hit.slot);
  const next = (edit?.last ?? hit.slot) + 1;
  return edit?.points[hit.offset + 1] ?? route.edits.get(next)?.points[0] ?? route.points[next];
};

const bank = (b: BridgeDeckSpec, pt: Pt2 | undefined) => {
  if (!pt) return 0;
  const along = (pt[0] - b.at[0]) * b.direction[0] + (pt[1] - b.at[1]) * b.direction[1];
  return Math.abs(along) >= b.span / 2 ? Math.sign(along) : 0;
};

interface Visit extends Crossing {
  readonly hitsDeck: boolean;
}

// A side approach or a turn on the same bank belongs to the adjacent
// crossing. Guiding it independently would add a full traversal.
const joinApproaches = (route: Route, b: BridgeDeckSpec, visits: readonly Visit[]) => {
  const crosses = ({ first, last, hitsDeck }: Visit) =>
    hitsDeck && bank(b, beforeHit(route, first)) * bank(b, afterHit(route, last)) === -1;
  const joined: Visit[] = [];
  for (const visit of visits) {
    const prior = joined.at(-1);
    if (!prior || (crosses(prior) && crosses(visit))) joined.push(visit);
    else
      joined[joined.length - 1] = {
        first: prior.first,
        last: visit.last,
        hitsDeck: prior.hitsDeck || visit.hitsDeck,
      };
  }
  return joined.filter((visit) => visit.hitsDeck);
};

const deckCrossings = (route: Route, order: number, b: BridgeDeckSpec, blocked: Blocked) => {
  const visits: Visit[] = [];
  let first: Hit | undefined;
  let last: Hit | undefined;
  let previous: Hit | undefined;
  let hitsDeck = false;
  const finish = () => {
    if (first && last) visits.push({ first, last, hitsDeck });
    first = last = undefined;
    hitsDeck = false;
  };
  const { at, direction } = b;
  const halfSpan = b.span * 0.5;
  const halfW = b.width * 0.5 + crossingMargin;
  const inspect = (pt: Pt2, slot: number, offset: number) => {
    const dx = pt[0] - at[0];
    const dz = pt[1] - at[1];
    const along = Math.abs(dx * direction[0] + dz * direction[1]);
    const across = Math.abs(-dx * direction[1] + dz * direction[0]);
    if (along > halfSpan + 2.5 || across > halfW + edgeMargin) return;
    const hit = { slot, offset };
    if (previous && !follows(route, previous, slot, offset)) finish();
    // A neighbouring deck can own interior points of one continuous visit.
    previous = hit;
    if (blocked(pt)) return;
    first ??= previous;
    last = previous;
    if (along <= halfSpan + 1.5 && across <= halfW) hitsDeck = true;
  };
  inspectCandidates(route, order, inspect);
  finish();
  return joinApproaches(route, b, visits);
};

const guideThroughDeckEnds = (
  prev: Pt2,
  next: Pt2,
  b: BridgeDeckSpec,
  blocked: Blocked,
  guard?: AlignBuildingGuard,
): readonly Pt2[] | null => {
  const signIn =
    (prev[0] - b.at[0]) * b.direction[0] + (prev[1] - b.at[1]) * b.direction[1] >= 0 ? 1 : -1;
  const half = b.span * 0.5;
  const endIn = pickClearDeckEnd(b, signIn, half, blocked, guard);
  const endOut = pickClearDeckEnd(b, -signIn, half, blocked, guard);
  if (!endIn || !endOut) return null;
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
  return [...(needIn ? [endIn] : []), deckA, b.at, deckB, ...(needOut ? [endOut] : [])];
};

const clearInterval = (route: Route, start: number, end: number) => {
  // Absorb intersecting edits, retaining any points outside the new hit span.
  for (let i = start; i <= end; i++) {
    const edit = route.edits.get(i);
    if (!edit) continue;
    route.starts.delete(edit.last);
    route.edits.delete(i);
    i = edit.last;
  }
  route.removed.fill(1, start + 1, end + 1);
};

const applyCrossing = (
  route: Route,
  b: BridgeDeckSpec,
  order: number,
  blocked: Blocked,
  { first, last }: Crossing,
  guard?: AlignBuildingGuard,
) => {
  const start = first.slot;
  const end = route.edits.get(last.slot)?.last ?? last.slot;
  const prefix = route.edits.get(start)?.points.slice(0, first.offset) ?? [];
  const suffix = route.edits.get(last.slot)?.points.slice(last.offset + 1) ?? [];
  const prev = beforeHit(route, first);
  const next = afterHit(route, last);
  if (!prev || !next) return;
  const deck = guideThroughDeckEnds(prev, next, b, blocked, guard);
  if (!deck) return;

  clearInterval(route, start, end);
  const points = prefix.length || suffix.length ? [...prefix, ...deck, ...suffix] : deck;
  route.edits.set(start, { last: end, points });
  route.starts.set(end, start);
  for (const pt of points) indexPoint(route, pt, start, order);
};

const applyDeck = (route: Route, b: BridgeDeckSpec, order: number, guard?: AlignBuildingGuard) => {
  const blocked: Blocked = ([x, z]) =>
    route.near(x, z).some(({ value }) => value.plan !== b && isPointOnBridgeDeck(value, x, z));
  // Work backwards so replacing a suffix preserves earlier offsets in the same edit.
  const crossings = deckCrossings(route, order, b, blocked);
  for (const crossing of crossings.reverse())
    applyCrossing(route, b, order, blocked, crossing, guard);
};

const guideRoute = (
  points: readonly Pt2[],
  plans: readonly BridgeDeckSpec[],
  near: Candidates,
  guard?: AlignBuildingGuard,
) => {
  const route: Route = {
    points,
    near,
    edits: new Map(),
    starts: new Map(),
    removed: new Uint8Array(points.length),
    candidates: plans.map(() => new Set<number>()),
  };
  points.forEach((pt, i) => indexPoint(route, pt, i, -1));
  plans.forEach((plan, i) => applyDeck(route, plan, i, guard));
  if (!route.edits.size) return points;
  const guided: Pt2[] = [];
  for (let i = 0; i < points.length; i++) {
    const edit = route.edits.get(i);
    if (!edit) guided.push(points[i]!);
    else {
      for (const pt of edit.points) guided.push(pt);
      i = edit.last;
    }
  }
  return guided;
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
    crossingMargin + edgeMargin,
  );
  const projected: readonly Pt2[] = pts2d.map((pt, i) =>
    i === 0 || i === pts2d.length - 1 ? pt : projectPtToBridgeDeck(pt, near, guard),
  );
  return resampleAlignedBridgePts(guideRoute(projected, plans, near, guard));
};

/** Converts bridge plans into oriented deck footprints for road stamping exclusion. */
export const toDeckFootprints = (plans: readonly BridgeDeckSpec[]): BridgeDeckFootprint[] =>
  plans.map(footprint);
