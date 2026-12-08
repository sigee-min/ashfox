import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldCompiledLane } from '../contract';
import { gridWorldCoord } from '../noise';
import { isWetCell, type VillageTerrainEnv } from './contract';
import { URBAN_ROAD_SURFACE_CODES } from './regime';

const applyUrbanCurbIdx = (
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  idx: number,
  dist: number,
  curbEdge: number,
  curbEnd: number,
  along: number,
  totalLen: number,
): void => {
  if (buildingsMask[idx] || isWetCell(env, idx)) return;
  const isCurbBand = dist <= curbEdge;
  const isDrain = isCurbBand && along >= 3 && along <= totalLen - 3 && Math.floor(along) % 12 === 6;
  const targetMask = isDrain ? 0.85 : isCurbBand ? 0.84 : dist <= curbEnd ? 0.78 : 0.42;
  if (env.roadMask[idx]! >= targetMask) return;
  env.roadMask[idx] = targetMask;
  env.roadSurface[idx] = isDrain
    ? URBAN_ROAD_SURFACE_CODES.stormDrainGrate
    : isCurbBand
      ? URBAN_ROAD_SURFACE_CODES.curbStone
      : URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
};

const stampUrbanCurbSegment = (
  a: readonly [number, number, number],
  b: readonly [number, number, number],
  halfW: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
  sidewalkW: number,
  alongStart: number,
  totalLen: number,
): number => {
  const [vx, vz] = [b[0] - a[0], b[2] - a[2]];
  const len2 = vx * vx + vz * vz;
  const len = Math.sqrt(len2);
  const diagPad = len > 1e-4 ? 0.22 * ((Math.abs(vx) + Math.abs(vz)) / len - 1) * env.cellSize : 0;
  const innerW = halfW + diagPad;
  const curbEdge = innerW + env.cellSize * 0.95;
  const curbEnd = innerW + Math.max(env.cellSize * 1.5, sidewalkW);
  const outer = curbEnd + 0.55;
  const half = env.size * 0.5;
  const maxG = env.gridSize - 1;
  const minX = Math.max(0, Math.floor((Math.min(a[0], b[0]) - outer + half) / env.cellSize));
  const maxX = Math.min(maxG, Math.ceil((Math.max(a[0], b[0]) + outer + half) / env.cellSize));
  const minZ = Math.max(0, Math.floor((Math.min(a[2], b[2]) - outer + half) / env.cellSize));
  const maxZ = Math.min(maxG, Math.ceil((Math.max(a[2], b[2]) + outer + half) / env.cellSize));
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const t = len2 > 1e-8 ? clamp01(((wx - a[0]) * vx + (wz - a[2]) * vz) / len2) : 0;
      const dist = Math.hypot(wx - (a[0] + vx * t), wz - (a[2] + vz * t));
      if (dist < innerW - 0.12 || dist > outer) continue;
      applyUrbanCurbIdx(
        env,
        buildingsMask,
        row + gx,
        dist,
        curbEdge,
        curbEnd,
        alongStart + t * len,
        totalLen,
      );
    }
  }
  return alongStart + len;
};

/** Stamps `modern_urban` curb stones, recessed storm-drain grates, and sidewalk pavers along a street. */
export const bakeModernUrbanCurbBorders = (
  lane: WorldCompiledLane,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const halfW = lane.width * 0.5;
  const sidewalkW = lane.sidewalkWidthM ?? 0;
  let totalLen = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    totalLen += Math.hypot(b[0] - a[0], b[2] - a[2]);
  }
  let along = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    along = stampUrbanCurbSegment(
      lane.points[i - 1]!,
      lane.points[i]!,
      halfW,
      env,
      buildingsMask,
      sidewalkW,
      along,
      totalLen,
    );
  }
};
