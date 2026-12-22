import { clamp01 } from '@ashfox/internal-contracts';
import { laneLength } from './laneLength';
import type { WorldCompiledLane } from '../contract';
import { gridWorldCoord } from '../noise';
import { isWetCell, type VillageTerrainEnv } from './contract';
import { roadSurfaceAt, URBAN_ROAD_SURFACE_CODES } from '../roadSurface';
import { resolveRoadEdgeCell, writeRoadCellOverrides } from '../roadProfile';
import { resolveDrainStationsFromPoints } from '../pcg/streetSection';
import {
  CLEARANCE_HARD_CORE,
  CLEARANCE_PAVED,
  markCorridorClearanceCell,
} from '../corridorClearance';

// Store only deviations from the main road profile, at the cell that won the paving pass.
export const paintPaving = (env: VillageTerrainEnv, idx: number, surface: number) => {
  env.roadSurface[idx] = surface;
  writeRoadCellOverrides(env.roadTiles, env.curbProfile, idx, surface, undefined, env.curbHeightM);
};
export const applyRoadLayer = (
  env: VillageTerrainEnv,
  idx: number,
  mask: number,
  surface: number,
): boolean => {
  if (env.roadMask[idx]! >= mask) return false;
  env.roadMask[idx] = mask;
  paintPaving(env, idx, surface);
  if (mask >= 0.72) {
    markCorridorClearanceCell(
      env.roadMask,
      idx,
      mask >= 0.85 ? CLEARANCE_PAVED | CLEARANCE_HARD_CORE : CLEARANCE_PAVED,
      env.heights[idx]!,
      'lane',
    );
  }
  return true;
};
interface PavingBand {
  readonly minDistance: number;
  readonly maxDistance: number;
  readonly paint: (idx: number, distance: number, t: number, lateral: number) => void;
}

/** Visits a clipped segment band in grid order. Each pass sets its own widths and writes. */
export const rasterizePavingSegment = (
  env: VillageTerrainEnv,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  halfWidth: number,
  bandOf: (paddedHalfWidth: number, length: number) => PavingBand,
): number => {
  const vx = bx - ax;
  const vz = bz - az;
  const len2 = vx * vx + vz * vz;
  const len = Math.sqrt(len2);
  const diagPad = len > 1e-4 ? 0.22 * ((Math.abs(vx) + Math.abs(vz)) / len - 1) * env.cellSize : 0;
  const { minDistance, maxDistance, paint } = bandOf(halfWidth + diagPad, len);
  const half = env.size * 0.5;
  const maxG = env.gridSize - 1;
  const minX = Math.max(0, Math.floor((Math.min(ax, bx) - maxDistance + half) / env.cellSize));
  const maxX = Math.min(maxG, Math.ceil((Math.max(ax, bx) + maxDistance + half) / env.cellSize));
  const minZ = Math.max(0, Math.floor((Math.min(az, bz) - maxDistance + half) / env.cellSize));
  const maxZ = Math.min(maxG, Math.ceil((Math.max(az, bz) + maxDistance + half) / env.cellSize));
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const t = len2 > 1e-8 ? clamp01(((wx - ax) * vx + (wz - az) * vz) / len2) : 0;
      const dist = Math.hypot(wx - (ax + vx * t), wz - (az + vz * t));
      if (dist < minDistance || dist > maxDistance) continue;
      paint(row + gx, dist, t, ((wz - az) * vx - (wx - ax) * vz) / (len || 1));
    }
  }
  return len;
};

const applyUrbanCurbIdx = (
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
  idx: number,
  dist: number,
  curbEdge: number,
  curbEnd: number,
  along: number,
  totalLen: number,
  drainStations?: readonly number[],
): void => {
  if (isProtected(idx) || isWetCell(env, idx)) return;
  const isCurbBand = dist <= curbEdge;
  const edge = resolveRoadEdgeCell(
    env.roadEdge,
    along,
    totalLen,
    drainStations ? { drainStations } : undefined,
  );
  if (!isCurbBand || !edge) {
    applyRoadLayer(env, idx, dist <= curbEnd ? 0.78 : 0.42, URBAN_ROAD_SURFACE_CODES.sidewalkPaver);
    return;
  }
  layEdge(env, idx, edge.code, edge.verge, edge.tile);
};

const layEdge = (
  env: VillageTerrainEnv,
  idx: number,
  code: number,
  verge: 'drain' | 'curb' | 'none',
  tile: string,
) => {
  const targetMask = verge === 'drain' ? 0.85 : 0.84;
  if (!applyRoadLayer(env, idx, targetMask, code)) return;
  const core = roadSurfaceAt(code).section.coreTile;
  if (env.roadTiles && (tile !== core || verge === 'none'))
    env.roadTiles[idx] = { code, tile, verge };
};

const stampUrbanCurbSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  halfW: number,
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
  sidewalkW: number,
  alongStart: number,
  totalLen: number,
  drainStations?: readonly number[],
): number => {
  const len = rasterizePavingSegment(env, a[0], a[2], b[0], b[2], halfW, (innerW, length) => {
    const curbEdge = innerW + env.cellSize * 0.95;
    const curbEnd = innerW + Math.max(env.cellSize * 1.5, sidewalkW);
    return {
      minDistance: innerW - 0.12,
      maxDistance: env.hasSidewalks === false ? curbEdge : curbEnd + 0.55,
      paint: (idx, dist, t) =>
        applyUrbanCurbIdx(
          env,
          isProtected,
          idx,
          dist,
          curbEdge,
          curbEnd,
          alongStart + t * length,
          totalLen,
          drainStations,
        ),
    };
  });
  return alongStart + len;
};

/** Stamps `paved` curb stones, low-point storm-drain grates, and sidewalk pavers along a street. */
export const bakeModernUrbanCurbBorders = (
  lane: WorldCompiledLane,
  env: VillageTerrainEnv,
  isProtected: (idx: number) => boolean,
): void => {
  const halfW = lane.width * 0.5;
  const sidewalkW = lane.sidewalkWidthM ?? 0;
  const totalLen = laneLength(lane.points);
  const drainStations = resolveDrainStationsFromPoints(lane.points);
  let along = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    along = stampUrbanCurbSegment(
      lane.points[i - 1]!,
      lane.points[i]!,
      halfW,
      env,
      isProtected,
      sidewalkW,
      along,
      totalLen,
      drainStations,
    );
  }
};
