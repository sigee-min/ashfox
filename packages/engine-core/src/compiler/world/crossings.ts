import type {
  WorldCompiledBridge,
  WorldCompiledRoad,
  WorldLake,
  WorldRiver,
  WorldRoadCrossing,
} from './contract';
import { findBridgeDeckAt } from './bridgeDeck';
import { isWaterCell, worldGridIndex } from './walkability';

/** Final water state the crossing pass reads (the same arrays the nav and water mesh read). */
export interface WorldCrossingWater {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly riverMask: Float32Array;
  readonly seaLevel: number;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly rivers: readonly WorldRiver[];
  readonly lakes: readonly WorldLake[];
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
  for (const lake of water.lakes) {
    const d = Math.hypot(lake.center[0] - x, lake.center[1] - z) - lake.radius;
    if (d < bestDist && d <= water.cellSize * 2) {
      bestDist = d;
      lakeId = lake.id;
    }
  }
  return lakeId ?? 'sea';
};

const detectRoadRuns = (
  road: WorldCompiledRoad,
  bridges: readonly WorldCompiledBridge[],
  water: WorldCrossingWater,
): WorldRoadCrossing[] => {
  const markers: WorldRoadCrossing[] = [];
  let open: { start: number; bridged: boolean } | null = null;
  const close = (): void => {
    if (!open) return;
    const p = road.points[open.start]!;
    const prev = road.points[Math.max(0, open.start - 1)]!;
    const next = road.points[Math.min(road.points.length - 1, open.start + 1)]!;
    const [dx, dz] = [next[0] - prev[0], next[2] - prev[2]];
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    markers.push({
      id: `${road.name}_crossing_${markers.length + 1}`,
      roadName: road.name,
      riverId: resolveWaterBodyId(water, p[0], p[2], worldGridIndex(water, p[0], p[2])),
      position: [p[0], p[1] + 0.5, p[2]],
      direction: [dx / len, dz / len],
      spanWidth: road.width + 1.5,
      bridged: open.bridged,
    });
    open = null;
  };
  for (let i = 0; i < road.points.length; i += 1) {
    const p = road.points[i]!;
    const idx = worldGridIndex(water, p[0], p[2]);
    if (!isWaterCell(water.heights, water.waterLevel, water.seaLevel, idx)) {
      close();
      continue;
    }
    const decked = Boolean(findBridgeDeckAt(bridges, p[0], p[2]));
    if (open) open.bridged &&= decked;
    else open = { start: i, bridged: decked };
  }
  close();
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
