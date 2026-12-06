import type { WorldSourceUnit } from '../../../project/world/contract';
import { gridWorldCoord } from '../noise';
import {
  clampAboveNeighborWater,
  distToSegment2d,
  isWetCell,
  type PlannedVillage,
  type VillageTerrainEnv,
} from './contract';
import { CIVIL_REGIME_PROFILES } from './regime';

interface HarmonicPatch {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly w: number;
  readonly h: number;
  readonly dirichlet: Uint8Array;
  readonly fixed: Uint8Array;
  readonly field: Float32Array;
}

const isProtectedFeaturePoint = (
  source: WorldSourceUnit | undefined,
  wx: number,
  wz: number,
): boolean => {
  if (!source) return false;
  for (const c of source.caves) {
    if (Math.hypot(wx - c.entrance[0], wz - c.entrance[2]) <= c.radius + 6) return true;
  }
  for (const l of source.landmarks) {
    if (Math.hypot(wx - l.at[0], wz - l.at[2]) <= 8) return true;
  }
  for (const z of source.zones) {
    const b = z.bounds;
    if (wx >= b.minX - 2 && wx <= b.maxX + 2 && wz >= b.minZ - 2 && wz <= b.maxZ + 2) return true;
  }
  return false;
};

const sampleStreetTarget = (village: PlannedVillage, wx: number, wz: number): number | null => {
  const nodeMap = new Map(village.streetGraph.nodes.map((n) => [n.id, n]));
  for (const edge of village.streetGraph.edges) {
    const n0 = nodeMap.get(edge.fromId);
    const n1 = nodeMap.get(edge.toId);
    if (!n0 || !n1) continue;
    const d = distToSegment2d([wx, wz], n0.pos, n1.pos);
    if (d > edge.width * 0.5) continue;
    const vx = n1.pos[0] - n0.pos[0];
    const vz = n1.pos[1] - n0.pos[1];
    const len2 = vx * vx + vz * vz;
    const t =
      len2 > 1e-6
        ? Math.max(0, Math.min(1, ((wx - n0.pos[0]) * vx + (wz - n0.pos[1]) * vz) / len2))
        : 0;
    return n0.elevation + (n1.elevation - n0.elevation) * t;
  }
  return null;
};

const seedHarmonicCell = (
  patch: HarmonicPatch,
  lx: number,
  lz: number,
  gx: number,
  gz: number,
  village: PlannedVillage,
  env: VillageTerrainEnv,
  source: WorldSourceUnit | undefined,
): void => {
  const pIdx = lz * patch.w + lx;
  const gIdx = gz * env.gridSize + gx;
  const wx = gridWorldCoord(gx, env.gridSize, env.size);
  const wz = gridWorldCoord(gz, env.gridSize, env.size);
  const dist = Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]);
  const outer = village.radius + village.blendWidth;
  if (
    isWetCell(env, gIdx) ||
    env.lockedPads[gIdx] ||
    dist > outer ||
    isProtectedFeaturePoint(source, wx, wz)
  ) {
    patch.dirichlet[pIdx] = 1;
    patch.fixed[pIdx] = 1;
    patch.field[pIdx] = env.heights[gIdx]!;
    return;
  }
  if (dist <= Math.max(2.5, village.plazaRadius * 0.65)) {
    patch.dirichlet[pIdx] = 1;
    patch.field[pIdx] = clampAboveNeighborWater(env, gIdx, village.plazaElevation);
    return;
  }
  const stY = sampleStreetTarget(village, wx, wz);
  if (stY !== null) {
    patch.dirichlet[pIdx] = 1;
    patch.field[pIdx] = clampAboveNeighborWater(env, gIdx, Math.round(stY));
    return;
  }
  patch.field[pIdx] = clampAboveNeighborWater(env, gIdx, env.heights[gIdx]!);
};

const lipschitzClampCell = (
  patch: HarmonicPatch,
  lx: number,
  lz: number,
  candidate: number,
  maxUp: number,
  maxDown: number,
): number => {
  let lo = -Infinity;
  let hi = Infinity;
  const w = patch.w;
  const pIdx = lz * w + lx;
  for (const nIdx of [pIdx - 1, pIdx + 1, pIdx - w, pIdx + w]) {
    const nh = patch.field[nIdx]!;
    lo = Math.max(lo, nh - maxDown);
    hi = Math.min(hi, nh + maxUp);
  }
  if (lo > hi) return (lo + hi) * 0.5;
  return Math.max(lo, Math.min(hi, candidate));
};

const relaxPatchPass = (
  patch: HarmonicPatch,
  village: PlannedVillage,
  env: VillageTerrainEnv,
  yardSlope: number,
): void => {
  const pioneer = village.explicitElevation !== undefined || village.radius >= 28;
  const cutStep = (pioneer ? 1.0 : 1.43) * env.cellSize;
  const fillStep = (pioneer ? 1.0 : 0.58) * env.cellSize;
  const yardStep = yardSlope * env.cellSize;
  for (let lz = 1; lz < patch.h - 1; lz += 1) {
    const wz = gridWorldCoord(patch.minZ + lz, env.gridSize, env.size);
    for (let lx = 1; lx < patch.w - 1; lx += 1) {
      const pIdx = lz * patch.w + lx;
      if (patch.dirichlet[pIdx]) continue;
      const wx = gridWorldCoord(patch.minX + lx, env.gridSize, env.size);
      const dist = Math.hypot(wx - village.plazaCenter[0], wz - village.plazaCenter[1]);
      const avg =
        (patch.field[pIdx - 1]! +
          patch.field[pIdx + 1]! +
          patch.field[pIdx - patch.w]! +
          patch.field[pIdx + patch.w]!) *
        0.25;
      const clamped =
        dist <= village.radius
          ? lipschitzClampCell(patch, lx, lz, avg, yardStep, yardStep)
          : lipschitzClampCell(patch, lx, lz, avg, cutStep, fillStep);
      const gIdx = (patch.minZ + lz) * env.gridSize + (patch.minX + lx);
      patch.field[pIdx] = clampAboveNeighborWater(env, gIdx, clamped);
    }
  }
};

const commitHarmonicField = (
  patch: HarmonicPatch,
  village: PlannedVillage,
  env: VillageTerrainEnv,
): void => {
  const yardSlope =
    village.explicitElevation !== undefined || village.regime === 'modern_urban'
      ? 0.04
      : Math.max(0.12, CIVIL_REGIME_PROFILES[village.regime].maxGradeSlope);
  for (let pass = 0; pass < 36; pass += 1) relaxPatchPass(patch, village, env, yardSlope);
  for (let lz = 1; lz < patch.h - 1; lz += 1) {
    const gz = patch.minZ + lz;
    for (let lx = 1; lx < patch.w - 1; lx += 1) {
      const pIdx = lz * patch.w + lx;
      if (patch.fixed[pIdx]) continue;
      const gIdx = gz * env.gridSize + (patch.minX + lx);
      if (!env.lockedPads[gIdx] && !isWetCell(env, gIdx)) {
        env.heights[gIdx] = clampAboveNeighborWater(env, gIdx, Math.round(patch.field[pIdx]!));
      }
    }
  }
};

/**
 * Solves a Lipschitz-bounded harmonic membrane (`nabla^2 h = 0`) across free interior & blend
 * cells while locking Dirichlet boundaries on building pads, forecourts, streets, caves, and wild rim.
 */
export const solveHarmonicSettlementMembrane = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  bounds: {
    readonly minX: number;
    readonly maxX: number;
    readonly minZ: number;
    readonly maxZ: number;
  },
  source?: WorldSourceUnit,
): void => {
  const w = bounds.maxX - bounds.minX + 1;
  const h = bounds.maxZ - bounds.minZ + 1;
  if (w < 3 || h < 3) return;
  const patch: HarmonicPatch = {
    minX: bounds.minX,
    maxX: bounds.maxX,
    minZ: bounds.minZ,
    maxZ: bounds.maxZ,
    w,
    h,
    dirichlet: new Uint8Array(w * h),
    fixed: new Uint8Array(w * h),
    field: new Float32Array(w * h),
  };
  for (let lz = 0; lz < h; lz += 1) {
    for (let lx = 0; lx < w; lx += 1) {
      seedHarmonicCell(patch, lx, lz, bounds.minX + lx, bounds.minZ + lz, village, env, source);
    }
  }
  commitHarmonicField(patch, village, env);
};
