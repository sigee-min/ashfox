import { WorldBoundsIndex, radiusBounds } from './spatialBins';
import { compareText } from '@ashfox/internal-contracts';
import type { WorldBridgeStyle } from '../../project/world/contract';
import { deckWidth, type RoadBridge } from './roadBridges';
import { indexAuthoredCrossings, fitBridgeBends } from './bridgeColumns';
import { gradeBridgeBankPairs } from './bridgeBanks';
import {
  bridgeAxisNear,
  deckCandidates,
  isPointOnBridgeDeck,
  snapBridgeDirection,
} from './bridgeDeck';
import { toDeckFootprints } from './bridgeAlign';
import {
  densifyPts2d,
  mergeOverlappingPlans,
  snapBridgeAt,
  snapEvenBridgeSpan,
  trimPlanPastPrev,
  widenPlanToDryBanks,
  type BridgeSynthWater,
  type Pt2,
  type ResolvedBridgePlan,
} from './bridgeWiden';
import type { CivilRegime, WorldLake } from './contract';
import { indexNearestPoint2d } from './nearestPoint';
import { sampleGridBilinear } from './noise';
import { isWaterCell, worldGridIndex } from './walkability';

export type { ResolvedBridgePlan };

/** Integer cell indices (`0..span-1`) of a bridge's abutments and river piers. */
export const computeBridgePierIndices = (
  span: number,
  style: WorldBridgeStyle,
): readonly number[] => {
  const last = Math.max(1, span - 1);
  if (style === 'ford') return [0, last];
  const bays =
    style === 'arch' ? (span >= 28 ? 3 : span >= 16 ? 2 : 1) : span >= 18 ? 3 : span >= 9 ? 2 : 1;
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
  style: WorldBridgeStyle,
): readonly (readonly [number, number])[] => {
  const halfSpan = Math.floor(span * 0.5);
  return computeBridgePierIndices(span, style).map((k) => {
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

/** Picks bridge deck style from civil regime, span length, and channel clearance. */
const resolveBridgeStyle = (
  regime: CivilRegime | undefined,
  span: number,
  clearance: number,
): WorldBridgeStyle => {
  if (regime === 'modern_urban') return 'girder';
  if (regime === 'rural') return span <= 10 && clearance < 2.2 ? 'ford' : 'timber';
  return span >= 11 ? 'arch' : 'timber';
};

const isNearAnyLake = (lakes: readonly WorldLake[], x: number, z: number, pad: number): boolean =>
  lakes.some((lk) => Math.hypot(lk.center[0] - x, lk.center[1] - z) <= lk.radius + pad);

export const indexCoverage = (plans: readonly ResolvedBridgePlan[]) => {
  if (!plans.length) return () => false;
  const candidates = deckCandidates(toDeckFootprints(plans), 0);
  return (x: number, z: number) =>
    candidates(x, z).some(({ value }) => isPointOnBridgeDeck(value, x, z));
};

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
        style: b.style,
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
  regime: CivilRegime | undefined,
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
    style: resolveBridgeStyle(regime, span, clearance),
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

export const indexPlanOverlaps = (plans: readonly ResolvedBridgePlan[]) => {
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

const appendClusterBridgePlan = (
  authored: readonly ResolvedBridgePlan[],
  covered: ReturnType<typeof indexCoverage>,
  clusters: ReturnType<typeof mergeAdjacentClusters>,
  roadName: string,
  roadWidth: number,
  pts2d: readonly Pt2[],
  water: BridgeSynthWater,
  regime: CivilRegime | undefined,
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
      regime,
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
  regime: CivilRegime | undefined,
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
    regime,
    out,
  );
  fitBridgeBends(water, out);
  const ordered = out.every((plan, i) => plan === authored[i])
    ? out
    : orderRoadBridges(out, finePts, nearest);
  gradeBridgeBankPairs(ordered, water);
  return ordered;
};
