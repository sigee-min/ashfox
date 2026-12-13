import type { WorldBridgeStyle } from '../../project/world/contract';
import type { ColumnGrid } from './columnGrid';
import { snapBridgeDirection } from './bridgeDeck';
import type { WorldLake } from './contract';
import { isWaterCell, worldGridIndex } from './walkability';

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
  readonly style: WorldBridgeStyle;
  readonly auto: boolean;
}

export interface BridgeSynthWater extends ColumnGrid {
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

export type Pt2 = readonly [number, number];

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
export const widenPlanToDryBanks = (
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
export const densifyPts2d = (pts: readonly Pt2[]): readonly Pt2[] => {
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
export const mergeOverlappingPlans = (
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
export const trimPlanPastPrev = (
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
