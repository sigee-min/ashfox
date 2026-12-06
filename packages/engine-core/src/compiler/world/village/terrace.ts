import { smoothstep } from '@ashfox/internal-contracts';
import { gridWorldCoord } from '../noise';
import {
  clampAboveNeighborWater,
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

interface PadBox {
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly footprint: readonly [number, number];
  readonly padElevation: number;
}

const collectPadBoxes = (village: PlannedVillage): readonly PadBox[] => {
  const boxes: PadBox[] = village.entries.map((e) => e.placement);
  for (const b of village.synthBuildings) {
    boxes.push({
      position: b.position,
      facingDeg: b.facingDeg,
      footprint: b.footprint,
      padElevation: b.baseY,
    });
  }
  for (const t of village.fortification?.towers ?? []) {
    boxes.push({
      position: [t.pos[0], t.baseY, t.pos[1]],
      facingDeg: 0,
      footprint: [t.radius * 2, t.radius * 2],
      padElevation: t.baseY,
    });
  }
  for (const f of village.farmPlots) {
    boxes.push({
      position: [f.center[0], f.elevation, f.center[1]],
      facingDeg: f.facingDeg,
      footprint: f.size,
      padElevation: f.elevation,
    });
  }
  return boxes;
};

const villageTerraceBounds = (
  village: PlannedVillage,
  boxes: readonly PadBox[],
  env: VillageTerrainEnv,
  outerPad: number,
): TerraceBounds => {
  let minX = village.plazaCenter[0] - village.plazaRadius - outerPad;
  let maxX = village.plazaCenter[0] + village.plazaRadius + outerPad;
  let minZ = village.plazaCenter[1] - village.plazaRadius - outerPad;
  let maxZ = village.plazaCenter[1] + village.plazaRadius + outerPad;
  for (const b of boxes) {
    const reach = Math.hypot(b.footprint[0], b.footprint[1]) * 0.5 + outerPad;
    minX = Math.min(minX, b.position[0] - reach);
    maxX = Math.max(maxX, b.position[0] + reach);
    minZ = Math.min(minZ, b.position[2] - reach);
    maxZ = Math.max(maxZ, b.position[2] + reach);
  }
  const half = env.size * 0.5;
  const toGrid = (w: number) =>
    Math.max(0, Math.min(env.gridSize - 1, Math.round((w + half) / env.cellSize)));
  return { minX: toGrid(minX), maxX: toGrid(maxX), minZ: toGrid(minZ), maxZ: toGrid(maxZ) };
};

const lockedBuildingElevation = (
  boxes: readonly PadBox[],
  entryCount: number,
  wx: number,
  wz: number,
  apron: number,
): number | null => {
  for (let i = 0; i < entryCount; i += 1) {
    const b = boxes[i]!;
    if (distToPlacementBox(b, wx, wz) <= apron) return b.padElevation;
  }
  let bestElev: number | null = null;
  let bestDist = Infinity;
  for (let i = entryCount; i < boxes.length; i += 1) {
    const b = boxes[i]!;
    const d = distToPlacementBox(b, wx, wz);
    if (d <= apron && d < bestDist) {
      bestDist = d;
      bestElev = b.padElevation;
      if (d <= 0.05) return bestElev;
    }
  }
  return bestElev;
};

const blendContourHeight = (
  village: PlannedVillage,
  boxes: readonly PadBox[],
  wx: number,
  wz: number,
  baseH: number,
  apron: number,
  outer: number,
): number | null => {
  let [wSum, hSum, maxW] = [0, 0, 0];
  for (const b of boxes) {
    const d = distToPlacementBox(b, wx, wz);
    if (d >= outer) continue;
    const w = smoothstep(outer, apron, d);
    wSum += w;
    hSum += w * b.padElevation;
    maxW = Math.max(maxW, w);
  }
  const pDist = Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]);
  const pCore = Math.max(3.0, village.plazaRadius * 0.65);
  const pOuter = pCore + village.blendWidth * 0.75;
  if (pDist < pOuter) {
    const pw = pDist <= pCore ? 1 : smoothstep(pOuter, pCore, pDist);
    wSum += pw;
    hSum += pw * village.plazaElevation;
    maxW = Math.max(maxW, pw);
  }
  if (maxW <= 1e-4 || wSum <= 1e-4) return null;
  return Math.round(baseH * (1 - maxW) + (hSum / wSum) * maxW);
};

const applyTerraceCell = (
  village: PlannedVillage,
  boxes: readonly PadBox[],
  env: VillageTerrainEnv,
  idx: number,
  wx: number,
  wz: number,
  apron: number,
  padApron: number,
  outer: number,
): void => {
  if (isWetCell(env, idx)) return;
  const locked = lockedBuildingElevation(boxes, village.entries.length, wx, wz, apron);
  if (locked !== null) {
    env.heights[idx] = clampAboveNeighborWater(env, idx, locked);
    for (let i = 0; i < village.entries.length; i += 1) {
      if (distToPlacementBox(boxes[i]!, wx, wz) <= padApron) {
        env.lockedPads[idx] = 1;
        break;
      }
    }
    return;
  }
  if (env.lockedPads[idx]) return;
  const contoured = blendContourHeight(village, boxes, wx, wz, env.baseHeights[idx]!, apron, outer);
  if (contoured !== null) env.heights[idx] = clampAboveNeighborWater(env, idx, contoured);
};

/** Applies stepped integer-voxel architectural terraces for buildings, towers, and plazas. */
export const applyVillageTerraces = (village: PlannedVillage, env: VillageTerrainEnv): void => {
  const boxes = collectPadBoxes(village);
  const apron = Math.max(1.65, env.cellSize * 1.55);
  const padApron = Math.max(1.5, env.cellSize * 1.45);
  const outer =
    apron +
    (village.tier === 'walled_city' || village.tier === 'metropolis' ? 2.5 : village.blendWidth);
  const bounds = villageTerraceBounds(village, boxes, env, outer + 2);
  for (let gz = bounds.minZ; gz <= bounds.maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = bounds.minX; gx <= bounds.maxX; gx += 1) {
      const wx = gridWorldCoord(gx, env.gridSize, env.size);
      applyTerraceCell(village, boxes, env, row + gx, wx, wz, apron, padApron, outer);
    }
  }
};
