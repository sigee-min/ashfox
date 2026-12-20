import { applyCivilGrading } from '../civilGrade';
import type { WorldSourceUnit } from '../../../project/world/contract';
import { gridWorldCoord } from '../noise';
import {
  clampAboveNeighborWater,
  distToPlacementBox,
  isWetCell,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';
import { solveHarmonicSettlementMembrane } from './harmonic';
import { plazaGradeWeight, quinticFade } from './plazaGrade';
import type { WorldXzBounds } from '../spatialBins';

interface PadBox {
  readonly position: readonly [number, number, number];
  readonly facingDeg: number;
  readonly footprint: readonly [number, number];
  readonly padElevation: number;
}

const collectPadBoxes = (village: PlannedVillage): readonly PadBox[] => {
  const boxes: PadBox[] = village.entries.map((e) => e.placement);
  for (const e of village.entries) {
    boxes.push({
      position: [e.doorThreshold[0], e.placement.padElevation, e.doorThreshold[1]],
      facingDeg: e.placement.facingDeg,
      footprint: [Math.min(4, Math.max(2, e.placement.footprint[0] * 0.5)), 3],
      padElevation: e.placement.padElevation,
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
): WorldXzBounds => {
  const reachR = village.radius + village.gradeWidth + 4;
  let minX = village.plazaCenter[0] - Math.max(village.plazaRadius + outerPad, reachR);
  let maxX = village.plazaCenter[0] + Math.max(village.plazaRadius + outerPad, reachR);
  let minZ = village.plazaCenter[1] - Math.max(village.plazaRadius + outerPad, reachR);
  let maxZ = village.plazaCenter[1] + Math.max(village.plazaRadius + outerPad, reachR);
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
  return {
    minX: toGrid(minX),
    maxX: toGrid(maxX),
    minZ: toGrid(minZ),
    maxZ: toGrid(maxZ),
  };
};

const lockedBuildingElevation = (
  boxes: readonly PadBox[],
  entryCount: number,
  wx: number,
  wz: number,
  apron: number,
): number | null => {
  for (let i = 0; i < entryCount / 2; i += 1) {
    if (distToPlacementBox(boxes[i]!, wx, wz) <= 0) return boxes[i]!.padElevation;
  }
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
    const w = quinticFade(outer, apron, d);
    wSum += w;
    hSum += w * b.padElevation;
    maxW = Math.max(maxW, w);
  }
  const plazaW = plazaGradeWeight(village, [wx, wz]);
  wSum += plazaW;
  hSum += plazaW * village.plazaElevation;
  maxW = Math.max(maxW, plazaW);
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
  entryLimit: number,
): void => {
  if (isWetCell(env, idx)) return;
  const locked = lockedBuildingElevation(boxes, entryLimit, wx, wz, apron);
  if (locked !== null) {
    env.heights[idx] = clampAboveNeighborWater(env, idx, locked);
    for (let i = 0; i < entryLimit; i += 1) {
      if (distToPlacementBox(boxes[i]!, wx, wz) <= padApron) {
        env.lockedPads[idx] = 1;
        break;
      }
    }
    return;
  }
  if (env.lockedPads[idx] || env.roadMask[idx]! >= 0.25 || (env.cavePortalMask?.[idx] ?? 0) !== 0)
    return;
  const contoured = blendContourHeight(village, boxes, wx, wz, env.baseHeights[idx]!, apron, outer);
  if (contoured !== null) env.heights[idx] = clampAboveNeighborWater(env, idx, contoured);
};

const stampGateApronDisks = (
  gates: PlannedVillage['streetGraph']['gates'],
  env: VillageTerrainEnv,
): void => {
  for (const g of gates) {
    const rad = Math.max(3.5, g.roadWidth * 0.65);
    const rc = Math.ceil((rad + 5) / env.cellSize);
    const cx = Math.max(
      0,
      Math.min(env.gridSize - 1, Math.round((g.pos[0] + env.size * 0.5) / env.cellSize)),
    );
    const cz = Math.max(
      0,
      Math.min(env.gridSize - 1, Math.round((g.pos[1] + env.size * 0.5) / env.cellSize)),
    );
    for (let gz = Math.max(0, cz - rc); gz <= Math.min(env.gridSize - 1, cz + rc); gz += 1) {
      const wz = gridWorldCoord(gz, env.gridSize, env.size);
      for (let gx = Math.max(0, cx - rc); gx <= Math.min(env.gridSize - 1, cx + rc); gx += 1) {
        const idx = gz * env.gridSize + gx;
        if (env.lockedPads[idx] || isWetCell(env, idx)) continue;
        if (
          Math.hypot(gridWorldCoord(gx, env.gridSize, env.size) - g.pos[0], wz - g.pos[1]) <= rad
        ) {
          env.heights[idx] = clampAboveNeighborWater(env, idx, g.y);
          env.lockedPads[idx] = 1;
        }
      }
    }
  }
};

/** Applies shared slope-preserving civil filter, Dirichlet pads + Lipschitz harmonic membrane. */
export const applyVillageTerraces = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  source?: WorldSourceUnit,
): void => {
  if (village.noiseDamp > 0) {
    const graded = applyCivilGrading(
      env.baseHeights,
      { gridSize: env.gridSize, size: env.size, cellSize: env.cellSize },
      [
        {
          id: `settlement:${village.name}`,
          priority: 10,
          noiseDamp: village.noiseDamp,
          smoothRadius: village.smoothRadius,
          falloffRadius: village.falloffRadius,
          retainingThreshold: village.retainingThreshold,
          edgeBlend: village.edgeBlend,
          bounds: {
            minX: village.plazaCenter[0] - village.radius,
            maxX: village.plazaCenter[0] + village.radius,
            minZ: village.plazaCenter[1] - village.radius,
            maxZ: village.plazaCenter[1] + village.radius,
          },
          signedDistance: (wx, wz) =>
            Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]) - village.radius,
        },
      ],
      {
        isExcluded: (idx) =>
          isWetCell(env, idx) ||
          Boolean(env.lockedPads[idx]) ||
          env.roadMask[idx]! >= 0.25 ||
          (env.cavePortalMask?.[idx] ?? 0) !== 0,
      },
    );
    for (let i = 0; i < graded.touched.length; i += 1) {
      if (graded.touched[i]) env.heights[i] = graded.heights[i]!;
    }
  }
  const boxes = collectPadBoxes(village);
  const apron = Math.max(1.65, env.cellSize * 1.55);
  const padApron = Math.max(1.5, env.cellSize * 1.45);
  const outer =
    apron +
    (village.tier === 'walled_city' || village.tier === 'metropolis' ? 2.5 : village.blendWidth);
  const bounds = villageTerraceBounds(village, boxes, env, outer + 2);
  const placedAndForecourts = village.entries.length * 2;
  for (let gz = bounds.minZ; gz <= bounds.maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, env.gridSize, env.size);
    const row = gz * env.gridSize;
    for (let gx = bounds.minX; gx <= bounds.maxX; gx += 1) {
      applyTerraceCell(
        village,
        boxes,
        env,
        row + gx,
        gridWorldCoord(gx, env.gridSize, env.size),
        wz,
        apron,
        padApron,
        outer,
        placedAndForecourts,
      );
    }
  }
  stampGateApronDisks(village.streetGraph.gates, env);
  solveHarmonicSettlementMembrane(village, env, bounds, source);
};
