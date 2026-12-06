import { round2 } from '@ashfox/internal-contracts';
import type { WorldBridgeStyle } from '../../project/world/contract';
import type { WorldLake } from './contract';
import { isWaterCell, worldGridIndex } from './walkability';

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

export interface BridgeSynthWater {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly riverMask: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly lakes: readonly WorldLake[];
  readonly seaLevel: number;
  readonly gridSize: number;
  readonly size: number;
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
  for (let d = 0.5; d <= Math.min(32, initHalf + 8); d += 0.5) {
    const x = origin[0] + dir[0] * sign * d;
    const z = origin[1] + dir[1] * sign * d;
    const dry = isCellDryBank(water, x, z);
    dryRun = dry ? dryRun + 0.5 : 0;
    if (d >= initHalf && dryRun >= 1.5) return d;
  }
  return initHalf;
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
  if (!hasWetUnderSpan(plan, water)) return plan;
  const initHalf = plan.span * 0.5;
  const [dx, dz] = [plan.direction[0] * initHalf, plan.direction[1] * initHalf];
  if (
    isCellDryBank(water, plan.at[0] - dx, plan.at[1] - dz) &&
    isCellDryBank(water, plan.at[0] + dx, plan.at[1] + dz)
  ) {
    return plan;
  }
  const halfA = walkDryBankAlong(plan.at, plan.direction, -1, initHalf, water);
  const halfB = walkDryBankAlong(plan.at, plan.direction, 1, initHalf, water);
  const shift = (halfB - halfA) * 0.5;
  return {
    ...plan,
    at: [
      round2(plan.at[0] + plan.direction[0] * shift),
      round2(plan.at[1] + plan.direction[1] * shift),
    ],
    span: Math.max(plan.span, Math.min(64, round2(halfA + halfB))),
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
  const span = round2(maxAlong - minAlong);
  if (span > 64) return null;
  const mid = (minAlong + maxAlong) * 0.5;
  return widenPlanToDryBanks(
    {
      ...prev,
      at: [
        round2(prev.at[0] + prev.direction[0] * mid),
        round2(prev.at[1] + prev.direction[1] * mid),
      ],
      span: Math.max(prev.span, span),
    },
    water,
  );
};
