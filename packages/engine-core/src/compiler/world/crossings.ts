import type {
  WorldCompiledBridge,
  WorldCompiledCave,
  WorldCompiledRoad,
  WorldLake,
  WorldRiver,
  WorldRoadCrossing,
} from './contract';
import { findBridgeDeckAt } from './bridgeDeck';
import { sampleRoadTunnelFloorAt } from './tunnelRoute';
import { isWaterCell, worldGridIndex } from './walkability';

/** Final water state the crossing pass reads (the same arrays the nav and water mesh read). */
interface WorldCrossingWater {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly riverMask: Float32Array;
  readonly seaLevel: number;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly rivers: readonly WorldRiver[];
  readonly lakes: readonly WorldLake[];
  readonly caves?: readonly WorldCompiledCave[];
}

const RIVER_CHANNEL_MASK = 0.22;

const nearestRiverId = (rivers: readonly WorldRiver[], x: number, z: number): string | null => {
  let bestId: string | null = null;
  let bestDist = Infinity;
  for (const r of rivers) {
    for (const rp of r.points) {
      const d = Math.hypot(rp[0] - x, rp[2] - z);
      if (d < bestDist) {
        bestDist = d;
        bestId = r.id;
      }
    }
  }
  return bestId;
};

const resolveWaterBodyId = (water: WorldCrossingWater, x: number, z: number, idx: number) => {
  if (water.riverMask[idx]! >= RIVER_CHANNEL_MASK) {
    const riverId = nearestRiverId(water.rivers, x, z);
    if (riverId) return riverId;
  }
  let lakeId: string | null = null;
  let bestDist = Infinity;
  let nearestAny: string | null = null;
  let bestAnyDist = Infinity;
  for (const lake of water.lakes) {
    const d = Math.hypot(lake.center[0] - x, lake.center[1] - z) - lake.radius;
    if (d < bestAnyDist) {
      bestAnyDist = d;
      nearestAny = lake.id;
    }
    if (d < bestDist && d <= water.cellSize * 2) {
      bestDist = d;
      lakeId = lake.id;
    }
  }
  if (lakeId) return lakeId;
  if (nearestAny && water.waterLevel[idx]! > water.seaLevel + 0.9) return nearestAny;
  return 'sea';
};

interface PendingCrossing {
  readonly start: number;
  readonly end: number;
  readonly bridged: boolean;
  readonly riverId: string;
}

const MERGE_GRAVEL_BAR_GAP_M = 6.0;

const flushCrossing = (
  road: WorldCompiledRoad,
  run: PendingCrossing,
  markers: WorldRoadCrossing[],
): void => {
  const p = road.points[run.start]!;
  const prev = road.points[Math.max(0, run.start - 1)]!;
  const next = road.points[Math.min(road.points.length - 1, run.start + 1)]!;
  const [dx, dz] = [next[0] - prev[0], next[2] - prev[2]];
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  markers.push({
    id: `${road.name}_crossing_${markers.length + 1}`,
    roadName: road.name,
    riverId: run.riverId,
    position: [p[0], p[1] + 0.5, p[2]],
    direction: [dx / len, dz / len],
    spanWidth: road.width + 1.5,
    bridged: run.bridged,
  });
};

const collectRawRuns = (
  road: WorldCompiledRoad,
  bridges: readonly WorldCompiledBridge[],
  water: WorldCrossingWater,
): PendingCrossing[] => {
  const runs: PendingCrossing[] = [];
  let open = null as PendingCrossing | null;
  for (let i = 0; i < road.points.length; i += 1) {
    const p = road.points[i]!;
    const idx = worldGridIndex(water, p[0], p[2]);
    const inTunnel =
      water.caves &&
      water.caves.length > 0 &&
      sampleRoadTunnelFloorAt(water.caves, p[0], p[2]) !== null;
    if (inTunnel || !isWaterCell(water.heights, water.waterLevel, water.seaLevel, idx)) {
      if (open) {
        runs.push(open);
        open = null;
      }
      continue;
    }
    const decked = Boolean(findBridgeDeckAt(bridges, p[0], p[2]));
    if (open) open = { ...open, end: i, bridged: open.bridged && decked };
    else
      open = {
        start: i,
        end: i,
        bridged: decked,
        riverId: resolveWaterBodyId(water, p[0], p[2], idx),
      };
  }
  if (open) runs.push(open);
  return runs;
};

const detectRoadRuns = (
  road: WorldCompiledRoad,
  bridges: readonly WorldCompiledBridge[],
  water: WorldCrossingWater,
): WorldRoadCrossing[] => {
  const raw = collectRawRuns(road, bridges, water);
  const merged: PendingCrossing[] = [];
  for (const r of raw) {
    const prev = merged[merged.length - 1];
    if (prev) {
      const a = road.points[prev.end]!;
      const b = road.points[r.start]!;
      const gap = Math.hypot(b[0] - a[0], b[2] - a[2]);
      if (gap <= MERGE_GRAVEL_BAR_GAP_M && prev.riverId === r.riverId) {
        merged[merged.length - 1] = {
          start: prev.start,
          end: r.end,
          bridged: prev.bridged && r.bridged,
          riverId: prev.riverId,
        };
        continue;
      }
    }
    merged.push(r);
  }
  const markers: WorldRoadCrossing[] = [];
  for (const run of merged) flushCrossing(road, run, markers);
  return markers;
};

/**
 * Detects every road/water crossing on the final graded terrain: each contiguous run of road
 * points over river, lake, or sea water is one crossing, bridged only when a deck spans the whole
 * run. Ferry routes cross water by design and are skipped.
 */
export const detectRoadCrossings = (
  roads: readonly WorldCompiledRoad[],
  bridges: readonly WorldCompiledBridge[],
  water: WorldCrossingWater,
): readonly WorldRoadCrossing[] =>
  roads.flatMap((road) => (road.routeKind === 'ferry' ? [] : detectRoadRuns(road, bridges, water)));
