import {
  bridgeStampLimit,
  WORLD_BRIDGE_MAX_DIMENSION,
  WORLD_BRIDGE_MAX_STAMPS,
} from '../../project/world/limits';
import type {
  BridgeProfile,
  StampKits,
  WorldCompiledBridge,
  WorldCompiledRoad,
  WorldKitStamp,
  WorldLake,
} from './contract';
import { floodFloorAt } from './contract';
import { columnLevel, type KitLookup, kitStampAt, type PlacementTerrain } from './footprint';
import {
  type ApproachConstraints,
  type BridgeDeckFootprint,
  bridgeDeckHeightAt,
  clampPolylineSlopes,
  coversDeck,
  deckCandidates,
  deckWidth,
  findBridgeDeckAt,
  getDeckIndex,
  isPointOnBridgeDeck,
  type Pt2 as Xz,
  type RoadBridge,
  type RoadBridgeZone,
  type RoadSpline,
  surfaceIndexOf,
} from './roadCore';
import { radiusBounds, WorldBoundsIndex, type WorldXzBounds } from './footprint';
import {
  blockCentre,
  columnAddress,
  type ColumnGrid,
  gridWorldCoord,
  indexNearestPoint2d,
  sampleGridBilinear,
  worldLod0ColumnGrid,
} from './terrain';
import { isWaterCell, worldGridIndex } from './walkability';
import { clamp01, compareText, round2 } from '@ashfox/internal-contracts';

const indexCoverage = (plans: readonly ResolvedBridgePlan[]) => {
  if (!plans.length) return () => false;
  const candidates = deckCandidates(toDeckFootprints(plans), 0);
  return (x: number, z: number) =>
    candidates(x, z).some(({ value }) => isPointOnBridgeDeck(value, x, z));
};

const plansOverlap = (prev: ResolvedBridgePlan, plan: ResolvedBridgePlan): boolean => {
  const [dx, dz] = [plan.at[0] - prev.at[0], plan.at[1] - prev.at[1]];
  const dot = Math.abs(
    prev.direction[0] * plan.direction[0] + prev.direction[1] * plan.direction[1],
  );
  if (dot >= 0.7) {
    const along = Math.abs(dx * prev.direction[0] + dz * prev.direction[1]);
    const across = Math.abs(-dx * prev.direction[1] + dz * prev.direction[0]);
    return (
      along < (prev.span + plan.span) * 0.5 + 2 && across < (prev.width + plan.width) * 0.5 + 3
    );
  }
  // Perpendicular spans need their stamped column bounds, not a centre-distance test.
  return false;
};

// Both axes are cardinal. Expand the query for the two strict separation tests.
const planBounds = (plan: ResolvedBridgePlan, pad: number) => {
  const [x, z] = plan.at;
  const along = plan.span / 2 + pad,
    across = plan.width / 2 + pad;
  return plan.direction[0] ? radiusBounds(x, z, along, across) : radiusBounds(x, z, across, along);
};

const indexPlanOverlaps = (plans: readonly ResolvedBridgePlan[]) => {
  const bins = new WorldBoundsIndex<number>();
  const record = (i: number) => bins.add(planBounds(plans[i]!, 0), i);
  plans.forEach((_, i) => record(i));
  const first = (plan: ResolvedBridgePlan) => {
    let best = -1;
    // A merged replacement retains its original ordinal, even when its bounds move.
    for (const { value: i } of bins.query(planBounds(plan, 3))) {
      if ((best < 0 || i < best) && plansOverlap(plans[i]!, plan)) best = i;
    }
    return best;
  };
  return { record, first };
};
const axisOffset = (n: number, i: number) => i - Math.floor(n / 2);

/** Keep one representative per actual column. Derive sides, piers and haunches
 * from the reduced axes so neither end disappears on a coarse grid. */
const axisOffsets = (grid: ColumnGrid, n: number, center: number, sign: number) => {
  const { step } = worldLod0ColumnGrid(grid);
  const columns = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const offset = axisOffset(n, i);
    const cell = columnAddress(grid, Math.round(center + sign * offset), step);
    columns.set(cell, offset);
  }
  return [...columns.values()];
};

export const deckGrid = (grid: ColumnGrid) =>
  ({ grid, step: worldLod0ColumnGrid(grid).step }) as const;

export type DeckGrid = ReturnType<typeof deckGrid>;

export const deckBounds = ({ grid, step }: DeckGrid, plan: ResolvedBridgePlan) => {
  const [dx, dz] = plan.direction;
  const extent = (center: number, sign: number, count: number) => {
    const cell = (i: number) => columnAddress(grid, center + sign * axisOffset(count, i), step);
    const first = cell(0);
    const last = cell(count - 1);
    return [Math.min(first, last), Math.max(first, last)] as const;
  };
  const [x0, x1] = extent(plan.at[0], dx || -dz, dx ? plan.span : plan.width);
  const [z0, z1] = extent(plan.at[1], dz || dx, dz ? plan.span : plan.width);
  return { minX: x0, maxX: x1, minZ: z0, maxZ: z1 };
};

// A generated span crossing both edges of an authored deck would split into
// two disconnected approaches. Keep the authored crossing for road alignment.
const indexAuthoredCrossings = (grid: ColumnGrid, authored: readonly ResolvedBridgePlan[]) => {
  const columns = deckGrid(grid);
  const bins = new WorldBoundsIndex<{
    readonly horizontal: boolean;
    readonly bounds: ReturnType<typeof deckBounds>;
  }>();
  for (const deck of authored) {
    const bounds = deckBounds(columns, deck);
    bins.add(bounds, { horizontal: Boolean(deck.direction[0]), bounds });
  }
  return (plan: ResolvedBridgePlan) => {
    if (!authored.length) return false;
    const a = deckBounds(columns, plan);
    const alongX = Boolean(plan.direction[0]);
    return bins.some(a, ({ horizontal, bounds: b }) => {
      if (alongX === horizontal) return false;
      return alongX
        ? a.minX < b.minX && a.maxX > b.maxX && a.minZ >= b.minZ && a.maxZ <= b.maxZ
        : a.minZ < b.minZ && a.maxZ > b.maxZ && a.minX >= b.minX && a.maxX <= b.maxX;
    });
  };
};

/** At a bend, shorten the generated approach in even increments. For an odd
 * overlap, trim one cell at the far bank to avoid a gap at the crossing. */
const fitBridgeBends = (grid: ColumnGrid, plans: ResolvedBridgePlan[]) => {
  const columns = deckGrid(grid);
  const reserved = new WorldBoundsIndex<ResolvedBridgePlan>();
  for (const p of plans) if (!p.auto) reserved.add(deckBounds(columns, p), p);
  for (const [index, plan] of plans.entries()) {
    if (!plan.auto) continue;
    const [dx, dz] = plan.direction;
    const fits = (candidate: ResolvedBridgePlan) => {
      const a = deckBounds(columns, candidate);
      return !reserved.some(a, () => true);
    };
    if (!fits(plan)) {
      for (let shift = 1; shift <= plan.span / 2; shift++) {
        const span = snapEvenBridgeSpan(plan.span - 2 * shift);
        const candidate = [shift - 1, 1 - shift, shift, -shift]
          .map((d): ResolvedBridgePlan => ({
            ...plan,
            span,
            at: [plan.at[0] + dx * d, plan.at[1] + dz * d],
          }))
          .find(fits);
        if (!candidate) continue;
        plans[index] = candidate;
        break;
      }
    }
    // Leave an unresolved conflict visible to final placement validation.
    reserved.add(deckBounds(columns, plans[index]!), plans[index]!);
  }
};
/** Snaps any 2D vector onto the nearest cardinal unit direction (`+X | -X | +Z | -Z`). */
export const snapBridgeDirection = (
  dx: number,
  dz: number,
): { readonly dir: readonly [number, number]; readonly deg: 0 | 90 | 180 | 270 } => {
  if (Math.abs(dx) >= Math.abs(dz)) {
    return dx >= 0 ? { dir: [1, 0], deg: 90 } : { dir: [-1, 0], deg: 270 };
  }
  return dz >= 0 ? { dir: [0, 1], deg: 0 } : { dir: [0, -1], deg: 180 };
};

type RoadSample = readonly [number, number];

/** Follow the contiguous chord around the nearest sample in road order. */
const bridgeAxisNear = (
  points: readonly RoadSample[],
  bestIdx: number,
  span: number,
): RoadSample => {
  if (points.length < 2) return [1, 0];
  const halfReach = Math.max(2, span * 0.4);
  let iA = bestIdx;
  while (
    iA > 0 &&
    Math.hypot(
      points[iA - 1]![0] - points[bestIdx]![0],
      points[iA - 1]![1] - points[bestIdx]![1],
    ) <= halfReach
  ) {
    iA -= 1;
  }
  let iB = bestIdx;
  while (
    iB < points.length - 1 &&
    Math.hypot(
      points[iB + 1]![0] - points[bestIdx]![0],
      points[iB + 1]![1] - points[bestIdx]![1],
    ) <= halfReach
  ) {
    iB += 1;
  }
  const a = points[Math.max(0, iA === bestIdx && bestIdx > 0 ? bestIdx - 1 : iA)]!;
  const b =
    points[
      Math.min(points.length - 1, iB === bestIdx && bestIdx < points.length - 1 ? bestIdx + 1 : iB)
    ]!;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  return snapBridgeDirection((b[0] - a[0]) / len, (b[1] - a[1]) / len).dir;
};

const isInnerBridgeDeck = (own: readonly WorldCompiledBridge[], wx: number, wz: number): boolean =>
  getDeckIndex(own)
    .candidates(wx, wz)
    .some(({ value }) => coversDeck(value, wx, wz, true));

const isTangentAligned = (
  pts: readonly (readonly [number, number, number])[],
  i: number,
  deck: WorldCompiledBridge,
): boolean => {
  const a = pts[Math.max(0, i - 1)]!;
  const b = pts[Math.min(pts.length - 1, i + 1)]!;
  const dx = b[0] - a[0];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dz);
  if (len < 1e-4) return true;
  return Math.abs((dx / len) * deck.direction[0] + (dz / len) * deck.direction[1]) >= 0.45;
};

/** The owning road can return across its own deck at a different elevation. */
const projectRoadDecks = (
  road: WorldCompiledRoad,
  own: readonly WorldCompiledBridge[],
  protectedPoints: readonly boolean[],
) => {
  const { candidates } = getDeckIndex(own);
  const locked: boolean[] = [];
  const points = road.points.map(([x, y, z], i): [number, number, number] => {
    const deck = protectedPoints[i]
      ? undefined
      : candidates(x, z).find(
          ({ value }) =>
            isPointOnBridgeDeck(value, x, z) && isTangentAligned(road.points, i, value),
        )?.value;
    locked.push(
      protectedPoints[i]! || i === 0 || i === road.points.length - 1 || deck !== undefined,
    );
    return [x, deck ? bridgeDeckHeightAt(deck, x, z) : y, z];
  });
  return { points, locked };
};
export const snapEvenBridgeSpan = (rawSpan: number): number =>
  Math.max(6, Math.min(64, Math.ceil(rawSpan / 2) * 2));

export const snapBridgeAt = (at: readonly [number, number]): readonly [number, number] => [
  Math.round(at[0]),
  Math.round(at[1]),
];

/** Planned bridge centerline/deck specification resolved before road vertical grading. */
export interface ResolvedBridgePlan {
  readonly name: string;
  readonly onRoad: string;
  readonly at: readonly [number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
  readonly profile: import('./contract').BridgeProfile;
  readonly auto: boolean;
}

interface BridgeSynthWater extends ColumnGrid {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly riverMask: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly lakes: readonly WorldLake[];
  readonly seaLevel: number;
  readonly cellSize: number;
  readonly isUnderTunnel?: (wx: number, wz: number) => boolean;
}

type Pt2 = readonly [number, number];

const isCellDryBank = (water: BridgeSynthWater, x: number, z: number): boolean => {
  const half = water.size * 0.5 - 1;
  if (x < -half || x > half || z < -half || z > half) return false;
  const idx = worldGridIndex(water, x, z);
  if (water.riverMask[idx]! >= 0.22) return false;
  if (isWaterCell(water.heights, water.waterLevel, water.seaLevel, idx)) return false;
  const floor = water.floodFloor?.[idx] ?? water.seaLevel + 0.5;
  return water.heights[idx]! >= floor - 0.5;
};

const walkDryBankAlong = (
  origin: Pt2,
  dir: Pt2,
  sign: -1 | 1,
  initHalf: number,
  water: BridgeSynthWater,
): number => {
  let dryRun = 0;
  const startD = Math.max(1, Math.ceil(initHalf));
  for (let d = 1; d <= Math.min(44, startD + 14); d += 1) {
    const x = origin[0] + dir[0] * sign * d;
    const z = origin[1] + dir[1] * sign * d;
    const dry = isCellDryBank(water, x, z);
    dryRun = dry ? dryRun + 1 : 0;
    if (d >= startD && dryRun >= 3) return d;
  }
  return startD;
};

const hasWetUnderSpan = (plan: ResolvedBridgePlan, water: BridgeSynthWater): boolean => {
  const steps = Math.max(4, Math.ceil(plan.span));
  for (let s = 0; s <= steps; s += 1) {
    const along = (s / steps - 0.5) * plan.span;
    const x = plan.at[0] + plan.direction[0] * along;
    const z = plan.at[1] + plan.direction[1] * along;
    const idx = worldGridIndex(water, x, z);
    if (
      water.riverMask[idx]! >= 0.15 ||
      (water.waterLevel[idx]! > water.seaLevel + 0.9 &&
        isWaterCell(water.heights, water.waterLevel, water.seaLevel, idx))
    ) {
      return true;
    }
  }
  return false;
};

/** Widens a river/inland bridge span so both abutments sit on dry banks outside the wet channel. */
const widenPlanToDryBanks = (
  plan: ResolvedBridgePlan,
  water: BridgeSynthWater,
): ResolvedBridgePlan => {
  const cardinal = snapBridgeDirection(plan.direction[0], plan.direction[1]).dir;
  const baseAt = snapBridgeAt(plan.at);
  const baseSpan = snapEvenBridgeSpan(plan.span);
  const basePlan: ResolvedBridgePlan = {
    ...plan,
    at: baseAt,
    direction: cardinal,
    span: baseSpan,
    width: Math.max(1, Math.round(plan.width)),
  };
  if (!hasWetUnderSpan(basePlan, water)) return basePlan;
  const initHalf = baseSpan * 0.5;
  const [dx, dz] = [cardinal[0] * initHalf, cardinal[1] * initHalf];
  if (
    isCellDryBank(water, baseAt[0] - dx, baseAt[1] - dz) &&
    isCellDryBank(water, baseAt[0] + dx, baseAt[1] + dz)
  ) {
    return basePlan;
  }
  const halfA = walkDryBankAlong(baseAt, cardinal, -1, initHalf, water);
  const halfB = walkDryBankAlong(baseAt, cardinal, 1, initHalf, water);
  const shift = Math.floor((halfB - halfA) * 0.5);
  const half = Math.max(baseSpan * 0.5, shift + halfA, halfB - shift);
  const nextSpan = snapEvenBridgeSpan(half * 2);
  return {
    ...basePlan,
    at: snapBridgeAt([baseAt[0] + cardinal[0] * shift, baseAt[1] + cardinal[1] * shift]),
    span: nextSpan,
  };
};

/** Densifies 2D road points to <= 0.5m spacing for accurate river-bank detection. */
const densifyPts2d = (pts: readonly Pt2[]): readonly Pt2[] => {
  if (pts.length < 2) return pts;
  const out: Pt2[] = [pts[0]!];
  for (let i = 1; i < pts.length; i += 1) {
    const [a, b] = [pts[i - 1]!, pts[i]!];
    const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.5));
    for (let s = 1; s <= steps; s += 1) {
      const t = s / steps;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
    }
  }
  return out;
};

/** Merges two collinear overlapping bridge spans into one continuous clear-span bridge. */
const mergeOverlappingPlans = (
  prev: ResolvedBridgePlan,
  cur: ResolvedBridgePlan,
  water: BridgeSynthWater,
): ResolvedBridgePlan | null => {
  const dot = Math.abs(prev.direction[0] * cur.direction[0] + prev.direction[1] * cur.direction[1]);
  if (dot < 0.7) return null;
  const proj = (p: ResolvedBridgePlan, s: -1 | 1): Pt2 => [
    p.at[0] + prev.direction[0] * (p.span * 0.5 * s),
    p.at[1] + prev.direction[1] * (p.span * 0.5 * s),
  ];
  const pts = [proj(prev, -1), proj(prev, 1), proj(cur, -1), proj(cur, 1)];
  let [minAlong, maxAlong] = [Infinity, -Infinity];
  for (const pt of pts) {
    const along =
      (pt[0] - prev.at[0]) * prev.direction[0] + (pt[1] - prev.at[1]) * prev.direction[1];
    minAlong = Math.min(minAlong, along);
    maxAlong = Math.max(maxAlong, along);
  }
  const rawSpan = maxAlong - minAlong;
  if (rawSpan > 64) return null;
  const span = snapEvenBridgeSpan(rawSpan);
  const mid = Math.round((minAlong + maxAlong) * 0.5);
  return widenPlanToDryBanks(
    {
      ...prev,
      at: snapBridgeAt([
        prev.at[0] + prev.direction[0] * mid,
        prev.at[1] + prev.direction[1] * mid,
      ]),
      span: Math.max(prev.span, span),
    },
    water,
  );
};

/** Trims an unmerged collinear bridge span cleanly past `prev` so neither abutment overlaps. */
const trimPlanPastPrev = (
  prev: ResolvedBridgePlan,
  plan: ResolvedBridgePlan,
): ResolvedBridgePlan | null => {
  const u = prev.direction;
  if (Math.abs(u[0] * plan.direction[0] + u[1] * plan.direction[1]) < 0.7) return null;
  const proj = (x: number, z: number) => (x - prev.at[0]) * u[0] + (z - prev.at[1]) * u[1];
  const [prevMin, prevMax] = [-prev.span * 0.5, prev.span * 0.5];
  const cMid = proj(plan.at[0], plan.at[1]);
  const [planMin, planMax] = [cMid - plan.span * 0.5, cMid + plan.span * 0.5];
  const extendPos = planMax - prevMax > prevMin - planMin;
  const start = extendPos ? Math.max(planMin, prevMax + 1) : planMin;
  const end = extendPos ? planMax : Math.min(planMax, prevMin - 1);
  if (end - start < 4) return null;
  const span = snapEvenBridgeSpan(end - start);
  const mid = extendPos ? start + span * 0.5 : end - span * 0.5;
  const lateral = -(plan.at[0] - prev.at[0]) * u[1] + (plan.at[1] - prev.at[1]) * u[0];
  return {
    ...plan,
    direction: u,
    at: snapBridgeAt([
      prev.at[0] + u[0] * mid - u[1] * lateral,
      prev.at[1] + u[1] * mid + u[0] * lateral,
    ]),
    span,
  };
};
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
interface ApproachTerrain {
  readonly roadSurface: Uint8Array;
  readonly lockedPads: Uint8Array;
  readonly tunnelSkip: (x: number, z: number) => boolean;
  readonly floodFloor: Float32Array | undefined;
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly seaLevel: number;
  readonly roadMask: Float32Array;
  readonly gridSize: number;
  readonly size: number;
  readonly riverMask: Float32Array;
}

interface ApproachStampEnv extends ApproachTerrain {
  readonly own: readonly WorldCompiledBridge[];
  readonly surfaceIndex: number;
  readonly bestDist: Map<number, number>;
}

const isSubmergedCell = (env: ApproachStampEnv, idx: number): boolean =>
  env.heights[idx]! <= env.seaLevel ||
  env.waterLevel[idx]! >= env.heights[idx]! + 0.05 ||
  env.riverMask[idx]! > 0.22;

const stampHeight = (env: ApproachStampEnv, idx: number, py: number): void => {
  if (env.lockedPads[idx]) return;
  const wl = env.waterLevel[idx]!;
  const dryFloor = Math.ceil(
    Math.max(env.floodFloor?.[idx] ?? -1e6, env.seaLevel + 0.88, wl > -1e5 ? wl + 0.88 : -1e6),
  );
  // Stagger adjacent half-block transitions so bilinear sampling preserves the
  // mean ramp grade without fractional terrain or a full-width step.
  const phase = ((idx % env.gridSize) + Math.floor(idx / env.gridSize)) % 2 ? 0.25 : -0.25;
  env.heights[idx] = Math.max(Math.round(py + phase), dryFloor);
};

const LIP_MASK = Math.fround(0.88);

const stampCellIfDry = (
  env: ApproachStampEnv,
  idx: number,
  dist: number,
  wx: number,
  wz: number,
  py: number,
  allowLip: boolean,
): void => {
  if (dist >= (env.bestDist.get(idx) ?? Infinity) || isSubmergedCell(env, idx)) return;
  if (allowLip ? isInnerBridgeDeck(env.own, wx, wz) : findBridgeDeckAt(env.own, wx, wz)) return;
  if (env.tunnelSkip(wx, wz)) return;
  env.bestDist.set(idx, dist);
  stampHeight(env, idx, py);
  if (env.roadMask[idx]! < LIP_MASK) {
    env.roadMask[idx] = LIP_MASK;
    env.roadSurface[idx] = env.surfaceIndex;
  }
};

const stampApproachCell = (
  env: ApproachStampEnv,
  px: number,
  pz: number,
  py: number,
  rad: number,
  rCells: number,
  allowLip = false,
): void => {
  const half = env.size * 0.5;
  const cellSize = env.size / (env.gridSize - 1);
  const cx = Math.max(0, Math.min(env.gridSize - 1, Math.round((px + half) / cellSize)));
  const cz = Math.max(0, Math.min(env.gridSize - 1, Math.round((pz + half) / cellSize)));
  for (let gz = Math.max(0, cz - rCells); gz <= Math.min(env.gridSize - 1, cz + rCells); gz += 1) {
    const wz = -half + gz * cellSize;
    for (
      let gx = Math.max(0, cx - rCells);
      gx <= Math.min(env.gridSize - 1, cx + rCells);
      gx += 1
    ) {
      const wx = -half + gx * cellSize;
      const d = Math.hypot(wx - px, wz - pz);
      if (d <= rad) stampCellIfDry(env, gz * env.gridSize + gx, d, wx, wz, py, allowLip);
    }
  }
};

const stampBridgeDeckEnds = (env: ApproachStampEnv, width: number): void => {
  const rad = Math.max(2.2, width * 0.5 + 1.0);
  const rCells = Math.ceil(rad / (env.size / (env.gridSize - 1)));
  for (const b of env.own) {
    for (const s of [-1, 1] as const) {
      const bx = b.position[0] + b.direction[0] * b.span * 0.5 * s;
      const bz = b.position[2] + b.direction[1] * b.span * 0.5 * s;
      stampApproachCell(env, bx, bz, s < 0 ? b.deckEnds[0] : b.deckEnds[1], rad, rCells, true);
    }
  }
};

const stampSegmentApproach = (
  env: ApproachStampEnv,
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  rad: number,
  rCells: number,
): void => {
  if (findBridgeDeckAt(env.own, a[0], a[2]) && findBridgeDeckAt(env.own, b[0], b[2])) return;
  const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[2] - a[2]) / 0.5));
  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    const [px, pz] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
    if (!findBridgeDeckAt(env.own, px, pz)) {
      stampApproachCell(env, px, pz, a[1] + (b[1] - a[1]) * t, rad, rCells, false);
    }
  }
};

const stampAbutmentBox = (env: ApproachStampEnv, ax: number, az: number, py: number): void => {
  const half = env.size * 0.5;
  const cellSize = env.size / (env.gridSize - 1);
  const gx0 = Math.max(0, Math.min(env.gridSize - 2, Math.floor((ax + half) / cellSize)));
  const gz0 = Math.max(0, Math.min(env.gridSize - 2, Math.floor((az + half) / cellSize)));

  for (const dz of [0, 1] as const) {
    for (const dx of [0, 1] as const) {
      const idx = (gz0 + dz) * env.gridSize + (gx0 + dx);
      if (
        !isSubmergedCell(env, idx) &&
        !env.tunnelSkip((gx0 + dx) * cellSize - half, (gz0 + dz) * cellSize - half)
      )
        stampHeight(env, idx, py);
    }
  }
};

const stampExactAbutmentLip = (env: ApproachStampEnv): void => {
  for (const b of env.own) {
    for (const sign of [-1, 1] as const) {
      const py = sign < 0 ? b.deckEnds[0] : b.deckEnds[1];
      for (const step of [0, 1] as const) {
        stampAbutmentBox(
          env,
          b.position[0] + sign * b.direction[0] * (b.span * 0.5 + step),
          b.position[2] + sign * b.direction[1] * (b.span * 0.5 + step),
          py,
        );
      }
    }
  }
};

const stampApproachTerrain = (
  env: ApproachStampEnv,
  pts: readonly (readonly [number, number, number])[],
  changed: readonly boolean[],
  width: number,
): void => {
  const rad = Math.max(1.5, width * 0.5);
  const rCells = Math.ceil(rad / (env.size / (env.gridSize - 1)));
  stampBridgeDeckEnds(env, width);
  for (let i = 1; i < pts.length; i += 1) {
    if (changed[i - 1] || changed[i]) stampSegmentApproach(env, pts[i - 1]!, pts[i]!, rad, rCells);
  }
  stampExactAbutmentLip(env);
};

// Fit a ramp from the gate centre before pinning the rest of its level apron.
// This keeps the full approach run available when selecting voxel transitions.
const gradeGateRamp = (
  pts: [number, number, number][],
  locked: boolean[],
  constraints: ApproachConstraints,
  road: WorldCompiledRoad,
  limit: number,
) => {
  const apron: number[] = [];
  const releaseApron = (start: number, step: number) => {
    if (!constraints.locked[start]) return;
    for (let i = start + step; constraints.locked[i] && pts[i]![1] === pts[start]![1]; i += step) {
      apron.push(i);
      locked[i] = false;
    }
  };
  releaseApron(0, 1);
  releaseApron(pts.length - 1, -1);
  clampPolylineSlopes(pts, limit, locked, constraints.floors);
  if (!apron.length) return;
  // Restore every pad, retaining the same rounding margin wherever the anchors permit.
  for (const i of apron) {
    pts[i]![1] = road.points[i]![1];
    locked[i] = true;
  }
  clampPolylineSlopes(pts, limit, locked, constraints.floors);
};

const gradeSingleRoadApproaches = (
  road: WorldCompiledRoad,
  constraints: ApproachConstraints,
  env: ApproachStampEnv,
): WorldCompiledRoad => {
  const { points: pts, locked } = projectRoadDecks(road, env.own, constraints.locked);
  const limit = Math.min(0.24, road.maxSlopeLimit * 0.78);
  gradeGateRamp(pts, locked, constraints, road, limit);
  // Stamp the graded profile before rounding for output. Rounding can move a
  // segment across a voxel midpoint or flag an untouched sample as changed.
  const changed = pts.map((p, i) => p[1] !== road.points[i]![1]);
  stampApproachTerrain(env, pts, changed, road.width);
  for (const [i, p] of pts.entries()) {
    if (constraints.locked[i]) continue;
    const rounded = round2(p[1]);
    p[1] = locked[i] ? rounded : Math.max(rounded, constraints.floors[i]!);
  }
  return { ...road, points: pts };
};

/** Ramps road approaches smoothly onto aligned bridge decks and updates dry road terrain heights. */
export const gradeBridgeApproaches = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
  approaches: ReadonlyMap<string, ApproachConstraints>,
  terrain: ApproachTerrain,
): readonly WorldCompiledRoad[] => {
  if (!bridges.length) return roads;
  const byRoad = new Map<string, WorldCompiledBridge[]>();
  for (const bridge of bridges) {
    const group = byRoad.get(bridge.roadName);
    if (group) group.push(bridge);
    else byRoad.set(bridge.roadName, [bridge]);
  }
  return roads.map((road) => {
    if (road.routeKind === 'ferry') return road;
    const own = byRoad.get(road.name);
    if (!own) return road;
    const constraints = approaches.get(road.name);
    if (!constraints) throw new Error(`Missing approach constraints for ${road.name}`);
    return gradeSingleRoadApproaches(road, constraints, {
      ...terrain,
      own,
      surfaceIndex: surfaceIndexOf(road.surface),
      bestDist: new Map<number, number>(),
    });
  });
};
interface BankPlanSpec {
  readonly at: readonly [number, number];
  readonly direction: readonly [number, number];
  readonly span: number;
  readonly width: number;
  readonly profile: import('./contract').BridgeProfile;
}

interface BankTerrainEnv {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly riverMask: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly seaLevel: number;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

interface ResolvedBankPair {
  readonly b: BankPlanSpec;
  readonly endA: readonly [number, number];
  readonly endB: readonly [number, number];
  yA: number;
  yB: number;
  readonly lockedA: boolean;
  readonly lockedB: boolean;
  readonly maxStep: number;
}

const stampAbutmentCell = (
  b: BankPlanSpec,
  bx: number,
  bz: number,
  wx: number,
  wz: number,
  idx: number,
  targetY: number,
  halfW: number,
  minBankAlong: number,
  water: BankTerrainEnv,
): void => {
  const along = Math.abs((wx - b.at[0]) * b.direction[0] + (wz - b.at[1]) * b.direction[1]);
  if (along < minBankAlong || Math.hypot(wx - bx, wz - bz) > halfW || water.lockedPads[idx]) return;
  const rm = water.riverMask[idx]!;
  if (rm > 0.25 || (rm >= 0.12 && water.waterLevel[idx]! > water.heights[idx]! + 0.05)) return;
  water.heights[idx] = targetY;
  if (rm < 0.12) {
    water.waterLevel[idx] = -1e6;
    water.riverMask[idx] = 0;
  }
  water.lockedPads[idx] = 1;
};

const stampAbutmentBankLock = (
  b: BankPlanSpec,
  bx: number,
  bz: number,
  targetY: number,
  halfW: number,
  water: BankTerrainEnv,
): void => {
  const half = water.size * 0.5;
  const radCells = Math.ceil((halfW + water.cellSize) / water.cellSize);
  const cx = Math.max(0, Math.min(water.gridSize - 1, Math.round((bx + half) / water.cellSize)));
  const cz = Math.max(0, Math.min(water.gridSize - 1, Math.round((bz + half) / water.cellSize)));
  const minBankAlong = b.span * 0.44;
  for (
    let gz = Math.max(0, cz - radCells);
    gz <= Math.min(water.gridSize - 1, cz + radCells);
    gz += 1
  ) {
    const wz = gridWorldCoord(gz, water.gridSize, water.size);
    for (
      let gx = Math.max(0, cx - radCells);
      gx <= Math.min(water.gridSize - 1, cx + radCells);
      gx += 1
    ) {
      const wx = gridWorldCoord(gx, water.gridSize, water.size);
      stampAbutmentCell(
        b,
        bx,
        bz,
        wx,
        wz,
        gz * water.gridSize + gx,
        targetY,
        halfW,
        minBankAlong,
        water,
      );
    }
  }
};

const sampleBankMinY = (
  b: BankPlanSpec,
  water: BankTerrainEnv,
  endA: readonly [number, number],
  endB: readonly [number, number],
  idxA: number,
  idxB: number,
  midIdx: number,
) => {
  const isMidWet =
    water.riverMask[midIdx]! > 0.08 ||
    isWaterCell(water.heights, water.waterLevel, water.seaLevel, midIdx);
  const floorA = floodFloorAt(water.floodFloor, idxA, water.seaLevel);
  const floorB = floodFloorAt(water.floodFloor, idxB, water.seaLevel);
  const bedH = sampleGridBilinear(water.heights, water.gridSize, water.size, b.at[0], b.at[1]);
  const minBank = isMidWet ? bedH + b.profile.clearance - Math.min(1.5, b.span * 0.08) : -1e6;
  const samp = (pt: readonly [number, number], fl: number) =>
    Math.round(
      Math.max(
        fl,
        minBank,
        sampleGridBilinear(water.heights, water.gridSize, water.size, pt[0], pt[1]),
      ),
    );
  return { floorA, floorB, minBank, yA: samp(endA, floorA), yB: samp(endB, floorB) };
};

const resolveBankPair = (b: BankPlanSpec, water: BankTerrainEnv): ResolvedBankPair => {
  const half = b.span * 0.5;
  const endA = [b.at[0] - b.direction[0] * half, b.at[1] - b.direction[1] * half] as const;
  const endB = [b.at[0] + b.direction[0] * half, b.at[1] + b.direction[1] * half] as const;
  const [idxA, idxB, midIdx] = [
    worldGridIndex(water, endA[0], endA[1]),
    worldGridIndex(water, endB[0], endB[1]),
    worldGridIndex(water, b.at[0], b.at[1]),
  ];
  const {
    floorA,
    floorB,
    minBank,
    yA: rawA,
    yB: rawB,
  } = sampleBankMinY(b, water, endA, endB, idxA, idxB, midIdx);
  const maxStep = Math.max(2, Math.floor(b.span * 0.18));
  const [lockedA, lockedB] = [water.lockedPads[idxA] === 1, water.lockedPads[idxB] === 1];
  const minDeck = Math.ceil(Math.max(floorA, floorB, minBank));
  let levelY = Math.max(minDeck, Math.round((rawA + rawB) * 0.5));
  if (lockedA && !lockedB) levelY = Math.max(minDeck, rawA);
  else if (lockedB && !lockedA) levelY = Math.max(minDeck, rawB);
  else if (lockedA && lockedB && Math.abs(rawA - rawB) <= maxStep) {
    levelY = Math.max(minDeck, rawA, rawB);
  }
  return { b, endA, endB, yA: levelY, yB: levelY, lockedA, lockedB, maxStep };
};

const couplePairGap = (prev: ResolvedBankPair, cur: ResolvedBankPair): void => {
  const gap = Math.hypot(cur.endA[0] - prev.endB[0], cur.endA[1] - prev.endB[1]);
  if (gap >= 18) return;
  const cap = Math.max(1, Math.floor(gap * 0.28));
  if (Math.abs(prev.yB - cur.yA) <= cap) return;
  const target = Math.round((prev.yB + cur.yA) * 0.5);
  if (!prev.lockedB) {
    prev.yB = Math.max(
      target - Math.floor(cap * 0.5),
      Math.min(target + Math.floor(cap * 0.5), prev.yB),
    );
    if (!prev.lockedA)
      prev.yA = Math.max(prev.yB - prev.maxStep, Math.min(prev.yB + prev.maxStep, prev.yA));
  }
  if (!cur.lockedA) {
    cur.yA = Math.max(prev.yB - cap, Math.min(prev.yB + cap, cur.yA));
    if (!cur.lockedB)
      cur.yB = Math.max(cur.yA - cur.maxStep, Math.min(cur.yA + cur.maxStep, cur.yB));
  }
};

/** Resolves coupled abutment elevations for all bridges on a road and locks dry bank pads. */
const gradeBridgeBankPairs = (bridges: readonly BankPlanSpec[], water: BankTerrainEnv): void => {
  const pairs = bridges.map((b) => resolveBankPair(b, water));
  for (let pass = 0; pass < 4; pass += 1) {
    for (let i = 1; i < pairs.length; i += 1) couplePairGap(pairs[i - 1]!, pairs[i]!);
  }
  for (const p of pairs) {
    const lockR = Math.min(2.8, Math.max(2.0, p.b.width * 0.4));
    stampAbutmentBankLock(p.b, p.endA[0], p.endA[1], p.yA, lockR, water);
    stampAbutmentBankLock(p.b, p.endB[0], p.endB[1], p.yB, lockR, water);
  }
};
type Bridge = Pick<RoadBridgeZone, 'x' | 'z' | 'width'>;

type Range = WorldXzBounds & { readonly start: number } & (
    { readonly left: null } | { readonly left: Range; readonly right: Range }
  );

// Keep the earliest segment in each direction. Reversing the projection can
// round its distance differently, so both directions participate in the search.
const segmentRanges = (points: readonly Xz[]): Range[] => {
  const seen = new Set<string>();
  const leaves: Range[] = [];
  const count = Math.max(1, points.length - 1);
  for (let start = 0; start < count; start++) {
    const [x, z] = points[start]!;
    const [bx, bz] = points[start + 1] ?? points[start]!;
    const key = `${x},${z},${bx},${bz}`;
    if (seen.has(key)) continue;
    seen.add(key);
    leaves.push({
      start,
      left: null,
      minX: Math.min(x, bx),
      maxX: Math.max(x, bx),
      minZ: Math.min(z, bz),
      maxZ: Math.max(z, bz),
    });
  }
  return leaves;
};

const buildRange = (leaves: readonly Range[], start: number, end: number): Range => {
  if (end - start === 1) return leaves[start]!;
  const mid = Math.floor((start + end) / 2);
  const left = buildRange(leaves, start, mid);
  const right = buildRange(leaves, mid, end);
  return {
    start: left.start,
    left,
    right,
    minX: Math.min(left.minX, right.minX),
    maxX: Math.max(left.maxX, right.maxX),
    minZ: Math.min(left.minZ, right.minZ),
    maxZ: Math.max(left.maxZ, right.maxZ),
  };
};

const lowerBound = ({ x, z }: Bridge, b: Range) =>
  Math.hypot(Math.max(0, b.minX - x, x - b.maxX), Math.max(0, b.minZ - z, z - b.maxZ));

const project = (points: readonly Xz[], segment: number, { x, z }: Bridge) => {
  const a = points[segment]!;
  const b = points[segment + 1] ?? a;
  const dx = b[0] - a[0],
    dz = b[1] - a[1];
  const length2 = dx * dx + dz * dz;
  const t = length2 === 0 ? 0 : clamp01(((x - a[0]) * dx + (z - a[1]) * dz) / length2);
  const distance = Math.hypot(x - (a[0] + t * dx), z - (a[1] + t * dz));
  return { distance, segment, t };
};

const nearest = (points: readonly Xz[], root: Range, bridge: Bridge) => {
  let best = { distance: Infinity, segment: Infinity, t: 0 };
  const visit = (node: Range, bound: number): void => {
    if (bound > best.distance || (bound === best.distance && node.start >= best.segment)) return;
    if (!node.left) {
      const hit = project(points, node.start, bridge);
      if (
        hit.distance < best.distance ||
        (hit.distance === best.distance && hit.segment < best.segment)
      )
        best = hit;
      return;
    }
    const l = lowerBound(bridge, node.left),
      r = lowerBound(bridge, node.right);
    if (l <= r) {
      visit(node.left, l);
      visit(node.right, r);
    } else {
      visit(node.right, r);
      visit(node.left, l);
    }
  };
  visit(root, 0);
  return best;
};

interface Miss {
  readonly segment: number;
  readonly t: number;
  readonly point: Xz;
}

/** Order ties by centre so declaration order never changes the retry route. */
export const insertMissedBridgeWaypoints = (
  { pts2d, legEnds }: RoadSpline,
  waypoints: readonly Xz[],
  bridges: readonly Bridge[],
): Xz[] | null => {
  if (!bridges.length || !pts2d.length) return null;
  const leaves = segmentRanges(pts2d);
  const root = buildRange(leaves, 0, leaves.length);
  const misses: Miss[] = [];
  for (const bridge of bridges) {
    const { distance, segment, t } = nearest(pts2d, root, bridge);
    if (distance > Math.max(2, bridge.width * 0.4))
      misses.push({ segment, t, point: [bridge.x, bridge.z] });
  }
  if (!misses.length) return null;
  misses.sort(
    (a, b) =>
      a.segment - b.segment || a.t - b.t || a.point[0] - b.point[0] || a.point[1] - b.point[1],
  );
  const out: Xz[] = [waypoints[0]!];
  let cursor = 0;
  for (let i = 0; i < legEnds.length; i++) {
    const end = legEnds[i]!;
    while (cursor < misses.length && (misses[cursor]!.segment < end || i === legEnds.length - 1)) {
      out.push(misses[cursor++]!.point);
    }
    out.push(waypoints[i + 1]!);
  }
  return out;
};
interface BridgeKitCtx {
  readonly bridge: WorldCompiledBridge;
  readonly slots: StampKits['fort'];
  /** Voxel terrain top (surface Y) of the column at world `(wx, wz)`. */
  readonly groundAt: (wx: number, wz: number) => number;
  readonly dx: number;
  readonly dz: number;
  readonly span: number;
  readonly widthBlocks: number;
  readonly deckY: number;
  readonly along: readonly number[];
  readonly across: readonly number[];
  readonly pierIndices: readonly number[];
  readonly pierSet: ReadonlySet<number>;
  readonly put: (
    piece: NonNullable<BridgeKitCtx['slots']['deck']>,
    x: number,
    y: number,
    z: number,
    count?: number,
  ) => void;
}

type RejectPlan = (name: string, expected: string) => never;

export const checkBridgeDimensions = (bridge: WorldCompiledBridge, reject: RejectPlan) => {
  const span = Math.max(2, Math.round(bridge.span));
  const widthBlocks = bridge.widthBlocks ?? Math.max(1, Math.round(bridge.width));
  const valid = (n: number) => Number.isSafeInteger(n) && n > 0 && n <= WORLD_BRIDGE_MAX_DIMENSION;
  if (
    !valid(span) ||
    !valid(widthBlocks) ||
    !Number.isSafeInteger(Math.round(bridge.position[0])) ||
    !Number.isSafeInteger(Math.round(bridge.position[2]))
  )
    reject(bridge.name, `safe bridge coordinates and dimensions <= ${WORLD_BRIDGE_MAX_DIMENSION}`);
  if (span * widthBlocks > WORLD_BRIDGE_MAX_STAMPS) reject(bridge.name, bridgeStampLimit);
  return { span, widthBlocks };
};

/**
 * Repeats 1 m slices from under the deck down to the voxel bank or bed (cut into a high bank at the deck
 * surface): bank abutments are `abutment` all the way, river piers a `pier_cap` over repeated
 * `pier_shaft`s.
 */
const emitPier = (ctx: BridgeKitCtx, k: number, wx: number, wz: number): void => {
  const bedY = ctx.groundAt(wx, wz);
  const top = ctx.deckY - 2;
  const isAbutment = k === 0 || k === ctx.span - 1;
  const base = Math.min(top, bedY);
  const { end, pier, cap } = ctx.slots;
  if (isAbutment) ctx.put(end!, wx, base, wz, top - base + 1);
  else if (pier) {
    if (base < top) ctx.put(pier, wx, base, wz, top - base);
    ctx.put(cap!, wx, top, wz);
  }
};

/** Arch haunches spring within the outer 30% of each bay next to its piers. */
const isHaunchCell = (k: number, pierIndices: readonly number[]): boolean => {
  let prevPier = 0;
  let nextPier = pierIndices[pierIndices.length - 1] ?? 1;
  for (let p = 1; p < pierIndices.length; p += 1) {
    if (k <= pierIndices[p]!) {
      prevPier = pierIndices[p - 1]!;
      nextPier = pierIndices[p]!;
      break;
    }
  }
  const localT = (k - prevPier) / Math.max(2, nextPier - prevPier);
  return Math.min(localT, 1 - localT) < 0.3;
};

const emitBridgeCell = (ctx: BridgeKitCtx, k: number, a: number): void => {
  const { bridge, deckY, dx, dz } = ctx;
  const along = ctx.along[k]!;
  const across = ctx.across[a]!;
  const wx = Math.round(bridge.position[0] + dx * along - dz * across);
  const wz = Math.round(bridge.position[2] + dz * along + dx * across);
  const { deck, end, pier, haunch, rail, light } = ctx.slots;
  ctx.put(deck!, wx, deckY - 1, wz);
  const isPier = ctx.pierSet.has(k);
  const isSide = a === 0 || a === ctx.widthBlocks - 1;
  const support = k === 0 || k === ctx.span - 1 ? end : pier;
  if (isPier && (isSide || support?.repeat === 'column')) emitPier(ctx, k, wx, wz);
  else if (haunch && !isPier && isHaunchCell(k, ctx.pierIndices))
    ctx.put(haunch, wx, deckY - 2, wz);
  if (!isSide || !rail) return;
  ctx.put(rail, wx, deckY, wz);
  if (isPier && light) ctx.put(light, wx, deckY + 1, wz);
};

const expandBridgeKit = (
  bridge: WorldCompiledBridge,
  slots: BridgeKitCtx['slots'],
  grid: ColumnGrid,
  groundAt: BridgeKitCtx['groundAt'],
  put: BridgeKitCtx['put'],
  reject: RejectPlan,
): void => {
  const dims = checkBridgeDimensions(bridge, reject);
  const [x, , z] = bridge.position;
  const [dx, dz] = bridge.direction;
  const along = axisOffsets(grid, dims.span, dx ? x : z, dx || dz);
  const across = axisOffsets(grid, dims.widthBlocks, dx ? z : x, dx || -dz);
  const span = along.length,
    widthBlocks = across.length;
  if (span < 2) reject(bridge.name, 'distinct bridge endpoint cells');
  const pierIndices = computeBridgePierIndices(span, bridge.profile.supports);
  const ctx: BridgeKitCtx = {
    bridge,
    slots,
    groundAt,
    dx: Math.round(bridge.direction[0]),
    dz: Math.round(bridge.direction[1]),
    span,
    widthBlocks,
    deckY: bridge.deckY ?? Math.round(bridge.position[1]),
    along,
    across,
    pierIndices,
    pierSet: new Set(pierIndices),
    put,
  };
  for (let k = 0; k < span; k += 1) {
    for (let a = 0; a < widthBlocks; a += 1) emitBridgeCell(ctx, k, a);
  }
};

/** Count the same vertical runs we emit, without allocating stamps or resolving kits. */
const checkStampBudget = (
  bridges: readonly WorldCompiledBridge[],
  kits: StampKits,
  hf: PlacementTerrain,
  groundAt: BridgeKitCtx['groundAt'],
  reject: RejectPlan,
) => {
  let left = WORLD_BRIDGE_MAX_STAMPS;
  for (const bridge of bridges) {
    const slots = kits[bridge.profile.kit]!;
    expandBridgeKit(
      bridge,
      slots,
      hf,
      groundAt,
      (_design, _x, y, _z, count = 1) => {
        if (!Number.isSafeInteger(y) || !Number.isSafeInteger(count) || count < 1 || count > left)
          reject(bridge.name, bridgeStampLimit);
        left -= count;
      },
      reject,
    );
  }
};

/**
 * Stamps every compiled bridge from its resolved kit on the final voxel
 * terrain (the same column elevation chunk meshing samples), so abutments and piers reach the
 * banks and river bed they stand on.
 */
export const attachBridgeKits = (
  bridges: readonly WorldCompiledBridge[],
  kits: StampKits,
  hf: PlacementTerrain,
  kit: KitLookup,
  reject: RejectPlan,
): readonly WorldCompiledBridge[] => {
  const groundAt = (wx: number, wz: number): number =>
    columnLevel(hf, ...blockCentre(hf, [wx, wz]));
  checkStampBudget(bridges, kits, hf, groundAt, reject);
  return bridges.map((bridge) => {
    const out: WorldKitStamp[] = [];
    const slots = kits[bridge.profile.kit]!;
    expandBridgeKit(
      bridge,
      slots,
      hf,
      groundAt,
      (design, x, y, z, count = 1) => {
        if (design === slots.deck && groundAt(x, z) > y + 1)
          reject(bridge.name, 'high bank above deck at cell ' + blockCentre(hf, [x, z]).join(','));
        const ref = kit(design.ref);
        for (let i = 0; i < count; i++) {
          const stamp = kitStampAt(hf, ref, x, y + i, z, bridge.cardinalDeg ?? 0);
          out.push(stamp);
        }
      },
      reject,
    );
    return { ...bridge, kit: out };
  });
};

const lowerBank = (hf: PlacementTerrain, cx: number, cz: number, deck: number) => {
  const lower = (v: number) => Math.floor((v + hf.size / 2) / hf.cellSize);
  for (const i of [lower(cx), lower(cx) + 1]) {
    for (const j of [lower(cz), lower(cz) + 1]) {
      const index = j * hf.gridSize + i;
      hf.heights[index] = Math.min(hf.heights[index]!, deck);
    }
  }
};

/** Lower high banks before measuring any pier. The four interpolation samples
 * belong to the final terrain shared by navigation, placement and meshing. */
export const cutBridgeBanks = (
  bridges: readonly WorldCompiledBridge[],
  kits: StampKits,
  hf: PlacementTerrain,
  reject: RejectPlan,
) => {
  for (const bridge of bridges) {
    const deck = bridge.deckY ?? bridge.position[1];
    const slots = kits[bridge.profile.kit]!;
    expandBridgeKit(
      bridge,
      slots,
      hf,
      () => deck,
      (design, x, _, z) => {
        if (design !== slots.deck) return;
        const [cx, cz] = blockCentre(hf, [x, z]);
        if (Math.max(Math.abs(cx), Math.abs(cz)) >= hf.size / 2)
          reject(bridge.name, 'missing bridge cell ' + [cx, cz].join(','));
        if (columnLevel(hf, cx, cz) <= deck) return;
        lowerBank(hf, cx, cz, deck);
      },
      reject,
    );
  }
};
type SelectBridge = (span: number, clearance: number) => BridgeProfile;

/** Integer cell indices (`0..span-1`) of a bridge's abutments and river piers. */
const computeBridgePierIndices = (span: number, supports: readonly number[]): readonly number[] => {
  const last = Math.max(1, span - 1);
  let bays = 1;
  for (const threshold of supports) if (span >= threshold) bays++;
  const set = new Set<number>([0, last]);
  for (let b = 1; b < bays; b += 1) {
    set.add(Math.round((b / bays) * last));
  }
  return [...set].sort((a, b) => a - b);
};

/** Exact integer `[x, z]` pier coordinates along a cardinal bridge span. */
export const buildBridgePierCoords = (
  center: readonly [number, number],
  dir: readonly [number, number],
  span: number,
  supports: readonly number[],
): readonly (readonly [number, number])[] => {
  const halfSpan = Math.floor(span * 0.5);
  return computeBridgePierIndices(span, supports).map((k) => {
    const along = k - halfSpan;
    return [Math.round(center[0] + dir[0] * along), Math.round(center[1] + dir[1] * along)];
  });
};

interface WetCluster {
  startIdx: number;
  endIdx: number;
  maxRiverMask: number;
  nearLake: boolean;
  hasInlandWater: boolean;
  pinStart?: boolean;
  pinEnd?: boolean;
}

const RIVER_MIN_MASK = 0.12;

const GRAVEL_BAR_GAP_M = 6.0;

const DRY_BANK_EXTEND_M = 2.6;

const isNearAnyLake = (lakes: readonly WorldLake[], x: number, z: number, pad: number): boolean =>
  lakes.some((lk) => Math.hypot(lk.center[0] - x, lk.center[1] - z) <= lk.radius + pad);

const scanWetRuns = (
  pts: readonly Pt2[],
  water: BridgeSynthWater,
  covered: ReturnType<typeof indexCoverage>,
): WetCluster[] => {
  const runs: WetCluster[] = [];
  let open: WetCluster | null = null;
  for (let i = 0; i < pts.length; i += 1) {
    const [x, z] = pts[i]!;
    const idx = worldGridIndex(water, x, z);
    const wet =
      !covered(x, z) &&
      !water.isUnderTunnel?.(x, z) &&
      (isWaterCell(water.heights, water.waterLevel, water.seaLevel, idx) ||
        water.riverMask[idx]! >= 0.22);
    if (!wet) {
      if (open) {
        runs.push(open);
        open = null;
      }
      continue;
    }
    const rMask = water.riverMask[idx]!;
    const lakeHit = isNearAnyLake(water.lakes, x, z, water.cellSize * 2);
    const inlandHit = water.waterLevel[idx]! > water.seaLevel + 0.9;
    if (open) {
      open.endIdx = i;
      open.maxRiverMask = Math.max(open.maxRiverMask, rMask);
      open.nearLake ||= lakeHit;
      open.hasInlandWater ||= inlandHit;
    } else {
      open = {
        startIdx: i,
        endIdx: i,
        maxRiverMask: rMask,
        nearLake: lakeHit,
        hasInlandWater: inlandHit,
      };
    }
  }
  if (open) runs.push(open);
  return runs;
};

const mergeAdjacentClusters = (pts: readonly Pt2[], runs: readonly WetCluster[]): WetCluster[] => {
  const merged: WetCluster[] = [];
  for (const run of runs) {
    const prev = merged[merged.length - 1];
    if (!prev) {
      merged.push({ ...run });
      continue;
    }
    const a = pts[prev.endIdx]!;
    const b = pts[run.startIdx]!;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) < GRAVEL_BAR_GAP_M) {
      prev.endIdx = run.endIdx;
      prev.maxRiverMask = Math.max(prev.maxRiverMask, run.maxRiverMask);
      prev.nearLake ||= run.nearLake;
      prev.hasInlandWater ||= run.hasInlandWater;
    } else {
      merged.push({ ...run });
    }
  }
  return merged;
};

const extendOntoDryBank = (
  pts: readonly Pt2[],
  fromIdx: number,
  step: -1 | 1,
  water: BridgeSynthWater,
): number => {
  const origin = pts[fromIdx]!;
  const pInit = pts[Math.max(0, Math.min(pts.length - 1, fromIdx + step))]!;
  const [d0x, d0z] = [pInit[0] - origin[0], pInit[1] - origin[1]];
  const d0Len = Math.hypot(d0x, d0z) || 1;
  let best = fromIdx;
  let idx = fromIdx + step;
  while (idx >= 0 && idx < pts.length) {
    const [x, z] = pts[idx]!;
    const [vx, vz] = [x - pts[idx - step]![0], z - pts[idx - step]![1]];
    const vLen = Math.hypot(vx, vz) || 1;
    const cell = worldGridIndex(water, x, z);
    const h = water.heights[cell]!;
    const wet = isWaterCell(water.heights, water.waterLevel, water.seaLevel, cell);
    if (!wet && d0Len > 0.1 && (vx * d0x + vz * d0z) / (vLen * d0Len) < 0.15) break;
    const floor = water.floodFloor?.[cell] ?? water.seaLevel + 0.5;
    best = idx;
    if (!wet && h >= floor && Math.hypot(x - origin[0], z - origin[1]) >= DRY_BANK_EXTEND_M) {
      return best;
    }
    if (Math.hypot(x - origin[0], z - origin[1]) >= 14) break;
    idx += step;
  }
  return best;
};

const isCoveredByAuthored = (
  covered: ReturnType<typeof indexCoverage>,
  pts: readonly Pt2[],
  cluster: WetCluster,
): boolean => {
  for (let i = cluster.startIdx; i <= cluster.endIdx; i += 1) {
    const [x, z] = pts[i]!;
    if (!covered(x, z)) return false;
  }
  return true;
};

// Build once on demand, sharing sample ordinals between axes and both ordering passes.
const roadSamples = (points: readonly (Pt2 | readonly [number, number, number])[]) => {
  let nearest: ReturnType<typeof indexNearestPoint2d<number>> | undefined;
  return (at: Pt2) => {
    nearest ??= indexNearestPoint2d(
      points.map((p, value) => ({
        pos: p.length === 2 ? p : ([p[0], p[2]] as const),
        value,
      })),
    );
    return nearest(at)?.value ?? 0;
  };
};

// Resolve ties on sparse roads by distance along the local deck axis.
export const orderRoadBridges = (
  plans: ResolvedBridgePlan[],
  points: readonly (Pt2 | readonly [number, number, number])[],
  nearest = roadSamples(points),
): ResolvedBridgePlan[] => {
  if (plans.length < 2) return plans;
  const ranked = plans.map((plan) => {
    const [x, z] = plan.at;
    const index = nearest(plan.at);
    const p = points[index];
    const [dx, dz] = plan.direction;
    const offset = (x - (p?.[0] ?? 0)) * dx + (z - (p?.at(-1) ?? 0)) * dz;
    return { plan, index, offset };
  });
  ranked.sort(
    (a, b) => a.index - b.index || a.offset - b.offset || compareText(a.plan.name, b.plan.name),
  );
  return ranked.map(({ plan }) => plan);
};

const buildAuthoredPlans = (
  bridges: readonly RoadBridge[],
  pts: readonly Pt2[],
  water: BridgeSynthWater,
  nearest: ReturnType<typeof roadSamples>,
): ResolvedBridgePlan[] => {
  return bridges.map((b) => {
    const snappedAt = snapBridgeAt([b.x, b.z]);
    return widenPlanToDryBanks(
      {
        name: b.name,
        onRoad: b.onRoad,
        at: snappedAt,
        direction: bridgeAxisNear(pts, nearest(snappedAt), b.span),
        span: b.span,
        width: b.width,
        profile: b.profile,
        auto: false,
      },
      water,
    );
  });
};

const buildClusterAutoPlan = (
  roadName: string,
  roadWidth: number,
  index: number,
  pts: readonly Pt2[],
  cluster: WetCluster,
  water: BridgeSynthWater,
  select: SelectBridge,
): ResolvedBridgePlan | null => {
  const ia = cluster.pinStart
    ? cluster.startIdx
    : extendOntoDryBank(pts, cluster.startIdx, -1, water);
  const ib = cluster.pinEnd ? cluster.endIdx : extendOntoDryBank(pts, cluster.endIdx, 1, water);
  const pa = pts[ia]!;
  const pb = pts[ib]!;
  const dx = pb[0] - pa[0];
  const dz = pb[1] - pa[1];
  const rawLen = Math.hypot(dx, dz);
  if (rawLen < 1.5) return null;
  const span = snapEvenBridgeSpan(rawLen);
  const canAuto =
    cluster.maxRiverMask >= RIVER_MIN_MASK ||
    cluster.hasInlandWater ||
    (cluster.nearLake && span <= 48);
  if (!canAuto) return null;
  const [cx, cz] = snapBridgeAt([(pa[0] + pb[0]) * 0.5, (pa[1] + pb[1]) * 0.5]);
  const dir = snapBridgeDirection(dx, dz).dir;
  const midIdx = worldGridIndex(water, cx, cz);
  const bedH = sampleGridBilinear(water.heights, water.gridSize, water.size, cx, cz);
  const clearance = Math.max(water.waterLevel[midIdx]!, water.seaLevel) - bedH;
  return {
    name: `${roadName}_auto_bridge_${index}`,
    onRoad: roadName,
    at: [cx, cz],
    direction: dir,
    span,
    width: deckWidth(roadWidth),
    profile: select(span, clearance),
    auto: true,
  };
};

const maxChordDevIdx = (
  pts: readonly Pt2[],
  s: number,
  e: number,
): { readonly idx: number; readonly dev: number } => {
  const a = pts[s]!;
  const b = pts[e]!;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
  const [ux, uz] = [(b[0] - a[0]) / len, (b[1] - a[1]) / len];
  let bestIdx = -1;
  let bestDev = 0;
  for (let i = s + 2; i <= e - 2; i += 1) {
    const dev = Math.abs(-(pts[i]![0] - a[0]) * uz + (pts[i]![1] - a[1]) * ux);
    if (dev > bestDev) {
      bestDev = dev;
      bestIdx = i;
    }
  }
  return { idx: bestIdx, dev: bestDev };
};

const splitCurvedCluster = (
  pts: readonly Pt2[],
  cluster: WetCluster,
  maxDev: number,
  depth: number,
  piers: number[],
): WetCluster[] => {
  if (depth >= 2 || cluster.endIdx - cluster.startIdx < 6) return [cluster];
  const { idx, dev } = maxChordDevIdx(pts, cluster.startIdx, cluster.endIdx);
  if (idx < 0 || dev <= maxDev) return [cluster];
  piers.push(idx);
  const left: WetCluster = {
    ...cluster,
    endIdx: Math.max(cluster.startIdx + 1, idx - 1),
    pinEnd: true,
  };
  const right: WetCluster = {
    ...cluster,
    startIdx: Math.min(cluster.endIdx - 1, idx + 1),
    pinStart: true,
  };
  return [
    ...splitCurvedCluster(pts, left, maxDev, depth + 1, piers),
    ...splitCurvedCluster(pts, right, maxDev, depth + 1, piers),
  ];
};

const appendClusterBridgePlan = (
  authored: readonly ResolvedBridgePlan[],
  covered: ReturnType<typeof indexCoverage>,
  clusters: ReturnType<typeof mergeAdjacentClusters>,
  roadName: string,
  roadWidth: number,
  pts2d: readonly Pt2[],
  water: BridgeSynthWater,
  select: SelectBridge,
  out: ResolvedBridgePlan[],
): void => {
  const crossings = indexAuthoredCrossings(water, authored);
  const overlaps = indexPlanOverlaps(out);
  let autoCount = 1;
  for (const cluster of clusters) {
    if (isCoveredByAuthored(covered, pts2d, cluster)) continue;
    const rawPlan = buildClusterAutoPlan(
      roadName,
      roadWidth,
      autoCount,
      pts2d,
      cluster,
      water,
      select,
    );
    if (!rawPlan) continue;
    const plan = widenPlanToDryBanks(rawPlan, water);
    if (crossings(plan)) continue;
    const overlapIdx = overlaps.first(plan);
    if (overlapIdx >= 0) {
      const prev = out[overlapIdx]!;
      const merged = mergeOverlappingPlans(prev, plan, water);
      if (merged) {
        out[overlapIdx] = merged;
        overlaps.record(overlapIdx);
        continue;
      }
      const trimmed = trimPlanPastPrev(prev, plan);
      if (!trimmed) continue;
      overlaps.record(out.push(trimmed) - 1);
      autoCount += 1;
      continue;
    }
    overlaps.record(out.push(plan) - 1);
    autoCount += 1;
  }
};

/**
 * Resolves authored bridges + clusters/synthesizes inland water crossings on `pts2d` and locks
 * flush abutment pads before vertical road grading runs.
 */
export const prepareRoadBridgesAndBanks = (
  bridges: readonly RoadBridge[],
  roadName: string,
  roadWidth: number,
  gradeTerrain: boolean,
  pts2d: readonly Pt2[],
  water: BridgeSynthWater,
  select: SelectBridge,
): readonly ResolvedBridgePlan[] => {
  if (!gradeTerrain && !bridges.length) return [];
  const finePts = densifyPts2d(pts2d);
  const nearest = roadSamples(finePts);
  const authored = orderRoadBridges(
    buildAuthoredPlans(bridges, finePts, water, nearest),
    finePts,
    nearest,
  );
  if (!gradeTerrain || finePts.length < 2) {
    gradeBridgeBankPairs(authored, water);
    return authored;
  }
  const covered = indexCoverage(authored);
  const merged = mergeAdjacentClusters(finePts, scanWetRuns(finePts, water, covered));
  if (!merged.length) {
    gradeBridgeBankPairs(authored, water);
    return authored;
  }
  const piers: number[] = [];
  const maxDev = Math.max(2.6, roadWidth * 0.42);
  const clusters = merged.flatMap((c) =>
    c.maxRiverMask >= RIVER_MIN_MASK || c.hasInlandWater || c.nearLake
      ? splitCurvedCluster(finePts, c, maxDev, 0, piers)
      : [c],
  );
  const out: ResolvedBridgePlan[] = [...authored];
  appendClusterBridgePlan(
    authored,
    covered,
    clusters,
    roadName,
    roadWidth,
    finePts,
    water,
    select,
    out,
  );
  fitBridgeBends(water, out);
  const ordered = out.every((plan, i) => plan === authored[i])
    ? out
    : orderRoadBridges(out, finePts, nearest);
  gradeBridgeBankPairs(ordered, water);
  return ordered;
};
