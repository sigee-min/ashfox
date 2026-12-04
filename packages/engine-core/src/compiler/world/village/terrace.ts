import { smoothstep } from '../../../math/scalar';
import { gridWorldCoord } from '../noise';
import {
  distToPlacementBox,
  isWetCell,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';

interface TerraceBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

const villageTerraceBounds = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  outerPad: number,
): TerraceBounds => {
  let minX = village.plazaCenter[0] - village.plazaRadius - outerPad;
  let maxX = village.plazaCenter[0] + village.plazaRadius + outerPad;
  let minZ = village.plazaCenter[1] - village.plazaRadius - outerPad;
  let maxZ = village.plazaCenter[1] + village.plazaRadius + outerPad;
  for (const e of village.entries) {
    const reach = Math.hypot(e.placement.footprint[0], e.placement.footprint[1]) * 0.5 + outerPad;
    minX = Math.min(minX, e.placement.position[0] - reach);
    maxX = Math.max(maxX, e.placement.position[0] + reach);
    minZ = Math.min(minZ, e.placement.position[2] - reach);
    maxZ = Math.max(maxZ, e.placement.position[2] + reach);
  }
  const half = env.size * 0.5;
  const toGrid = (w: number) =>
    Math.max(0, Math.min(env.gridSize - 1, Math.round((w + half) / env.cellSize)));
  return { minX: toGrid(minX), maxX: toGrid(maxX), minZ: toGrid(minZ), maxZ: toGrid(maxZ) };
};

const lockedBuildingElevation = (
  village: PlannedVillage,
  wx: number,
  wz: number,
  apron: number,
): number | null => {
  for (const e of village.entries) {
    if (distToPlacementBox(e.placement, wx, wz) <= apron) return e.placement.padElevation;
  }
  return null;
};

const blendContourHeight = (
  village: PlannedVillage,
  wx: number,
  wz: number,
  baseH: number,
  apron: number,
  outer: number,
): number | null => {
  let wSum = 0;
  let hSum = 0;
  let maxW = 0;
  for (const e of village.entries) {
    const d = distToPlacementBox(e.placement, wx, wz);
    if (d >= outer) continue;
    const w = smoothstep(outer, apron, d);
    wSum += w;
    hSum += w * e.placement.padElevation;
    maxW = Math.max(maxW, w);
  }
  const pDist = Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]);
  const pCore = Math.max(3.0, village.plazaRadius * 0.58);
  const pOuter = pCore + village.blendWidth * 0.75;
  if (pDist < pOuter) {
    const pw = pDist <= pCore ? 1 : smoothstep(pOuter, pCore, pDist);
    wSum += pw;
    hSum += pw * village.plazaElevation;
    maxW = Math.max(maxW, pw);
  }
  if (maxW <= 1e-4 || wSum <= 1e-4) return null;
  const target = hSum / wSum;
  return Math.round(baseH * (1 - maxW) + target * maxW);
};

/**
 * Applies per-building integer-voxel contour terraces and smooth outer skirt blending for a
 * declarative village, preserving water bodies and natural slope character.
 */
export const applyVillageTerraces = (village: PlannedVillage, env: VillageTerrainEnv): void => {
  const apron = Math.max(1.15, env.cellSize * 1.15);
  const outer = apron + village.blendWidth;
  const bounds = villageTerraceBounds(village, env, outer + 2);
  for (let gz = bounds.minZ; gz <= bounds.maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = bounds.minX; gx <= bounds.maxX; gx += 1) {
      const idx = row + gx;
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      const locked = lockedBuildingElevation(village, wx, wz, apron);
      if (locked !== null) {
        env.heights[idx] = locked;
        env.lockedPads[idx] = 1;
        continue;
      }
      if (env.lockedPads[idx] || isWetCell(env, idx)) continue;
      const contoured = blendContourHeight(village, wx, wz, env.baseHeights[idx]!, apron, outer);
      if (contoured !== null) env.heights[idx] = contoured;
    }
  }
};
