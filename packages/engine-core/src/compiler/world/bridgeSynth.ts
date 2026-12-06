import { round2 } from '@ashfox/internal-contracts';
import type { WorldBridgeStyle, WorldSourceUnit } from '../../project/world/contract';
import { gradeBridgeBankPairs } from './bridgeBanks';
import { bridgeAxisNear, isPointOnBridgeDeck, type BridgeDeckFootprint } from './bridgeDeck';
import { toDeckFootprints } from './bridgeAlign';
import type { CivilRegime, WorldLake } from './contract';
import { gridWorldCoord, sampleGridBilinear } from './noise';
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

interface BridgeSynthWater {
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

type Pt2 = readonly [number, number];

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

const scanWetRuns = (
  pts: readonly Pt2[],
  water: BridgeSynthWater,
  authored: readonly BridgeDeckFootprint[],
): WetCluster[] => {
  const runs: WetCluster[] = [];
  let open: WetCluster | null = null;
  for (let i = 0; i < pts.length; i += 1) {
    const [x, z] = pts[i]!;
    const idx = worldGridIndex(water, x, z);
    const onAuthored = authored.some((fp) => isPointOnBridgeDeck(fp, x, z));
    const wet =
      !onAuthored &&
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
  authored: readonly ResolvedBridgePlan[],
  pts: readonly Pt2[],
  cluster: WetCluster,
): boolean => {
  if (authored.length === 0) return false;
  const footprints: BridgeDeckFootprint[] = authored.map((b) => ({
    position: [b.at[0], 0, b.at[1]],
    direction: b.direction,
    span: b.span,
    width: b.width,
  }));
  for (let i = cluster.startIdx; i <= cluster.endIdx; i += 1) {
    const [x, z] = pts[i]!;
    if (!footprints.some((fp) => isPointOnBridgeDeck(fp, x, z))) return false;
  }
  return true;
};

const buildAuthoredPlans = (
  source: WorldSourceUnit,
  roadName: string,
  roadWidth: number,
  pts: readonly Pt2[],
): ResolvedBridgePlan[] => {
  const pts3 = pts.map(([x, z]): readonly [number, number, number] => [x, 0, z]);
  return source.bridges
    .filter((b) => b.onRoad === roadName)
    .map((b) => ({
      name: b.name,
      onRoad: roadName,
      at: b.at,
      direction: bridgeAxisNear(pts3, b.at[0], b.at[1], b.span),
      span: b.span,
      width: b.width ?? roadWidth,
      style: b.style,
      auto: false,
    }));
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
  const span = Math.max(6, Math.min(64, round2(rawLen)));
  const canAuto =
    cluster.maxRiverMask >= RIVER_MIN_MASK ||
    cluster.hasInlandWater ||
    (cluster.nearLake && span <= 48);
  if (!canAuto) return null;
  const cx = round2((pa[0] + pb[0]) * 0.5);
  const cz = round2((pa[1] + pb[1]) * 0.5);
  const dir: readonly [number, number] = [dx / rawLen, dz / rawLen];
  const midIdx = worldGridIndex(water, cx, cz);
  const bedH = sampleGridBilinear(water.heights, water.gridSize, water.size, cx, cz);
  const clearance = Math.max(water.waterLevel[midIdx]!, water.seaLevel) - bedH;
  return {
    name: `${roadName}_auto_bridge_${index}`,
    onRoad: roadName,
    at: [cx, cz],
    direction: dir,
    span,
    width: roadWidth,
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

const stampShorePocketCauseway = (
  pts: readonly Pt2[],
  startIdx: number,
  endIdx: number,
  roadWidth: number,
  water: BridgeSynthWater,
): void => {
  const half = water.size * 0.5;
  const halfW = Math.max(2.2, roadWidth * 0.6);
  const radCells = Math.ceil((halfW + water.cellSize) / water.cellSize);
  for (let i = Math.max(0, startIdx); i <= Math.min(pts.length - 1, endIdx); i += 1) {
    const [px, pz] = pts[i]!;
    const cx = Math.max(0, Math.min(water.gridSize - 1, Math.round((px + half) / water.cellSize)));
    const cz = Math.max(0, Math.min(water.gridSize - 1, Math.round((pz + half) / water.cellSize)));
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
        if (Math.hypot(wx - px, wz - pz) > halfW) continue;
        const idx = gz * water.gridSize + gx;
        if (water.lockedPads[idx]) continue;
        const datum = Math.max(
          water.floodFloor?.[idx] ?? water.seaLevel + 1.0,
          water.waterLevel[idx]! + 0.85,
          water.seaLevel + 1.0,
        );
        water.heights[idx] = Math.max(water.heights[idx]!, datum);
        water.waterLevel[idx] = -1e6;
        water.riverMask[idx] = 0;
        water.lockedPads[idx] = 1;
      }
    }
  }
};

const appendClusterBridgePlan = (
  authored: readonly ResolvedBridgePlan[],
  clusters: ReturnType<typeof mergeAdjacentClusters>,
  roadName: string,
  roadWidth: number,
  pts2d: readonly Pt2[],
  water: BridgeSynthWater,
  regime: CivilRegime | undefined,
  out: ResolvedBridgePlan[],
): void => {
  let autoCount = 1;
  for (const cluster of clusters) {
    if (isCoveredByAuthored(authored, pts2d, cluster)) continue;
    const plan = buildClusterAutoPlan(
      roadName,
      roadWidth,
      autoCount,
      pts2d,
      cluster,
      water,
      regime,
    );
    if (!plan) continue;
    const overlapsExisting = out.some(
      (prev) =>
        Math.hypot(prev.at[0] - plan.at[0], prev.at[1] - plan.at[1]) <
        Math.min(prev.span, plan.span) * 0.75,
    );
    if (overlapsExisting) {
      const a = pts2d[cluster.startIdx]!;
      const b = pts2d[cluster.endIdx]!;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= 12) {
        stampShorePocketCauseway(pts2d, cluster.startIdx - 1, cluster.endIdx + 1, roadWidth, water);
      }
      continue;
    }
    out.push(plan);
    autoCount += 1;
  }
};

/**
 * Resolves authored bridges + clusters/synthesizes inland water crossings on `pts2d` and locks
 * flush abutment pads before vertical road grading runs.
 */
export const prepareRoadBridgesAndBanks = (
  source: WorldSourceUnit,
  roadName: string,
  roadWidth: number,
  gradeTerrain: boolean,
  pts2d: readonly Pt2[],
  water: BridgeSynthWater,
  regime: CivilRegime | undefined,
): readonly ResolvedBridgePlan[] => {
  const authored = buildAuthoredPlans(source, roadName, roadWidth, pts2d);
  if (!gradeTerrain || pts2d.length < 2) {
    gradeBridgeBankPairs(authored, water);
    return authored;
  }
  const merged = mergeAdjacentClusters(
    pts2d,
    scanWetRuns(pts2d, water, toDeckFootprints(authored)),
  );
  const piers: number[] = [];
  const maxDev = Math.max(2.6, roadWidth * 0.42);
  const clusters = merged.flatMap((c) =>
    c.maxRiverMask >= RIVER_MIN_MASK || c.hasInlandWater || c.nearLake
      ? splitCurvedCluster(pts2d, c, maxDev, 0, piers)
      : [c],
  );
  for (const pIdx of piers) stampShorePocketCauseway(pts2d, pIdx - 2, pIdx + 2, roadWidth, water);
  const out: ResolvedBridgePlan[] = [...authored];
  appendClusterBridgePlan(authored, clusters, roadName, roadWidth, pts2d, water, regime, out);
  gradeBridgeBankPairs(out, water);
  return out;
};
