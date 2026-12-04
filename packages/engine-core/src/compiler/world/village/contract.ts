import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorldVillageCenter,
  WorldVillageDressing,
  WorldVillagePlan,
} from '../../../project/world/contract';
import { isInsideWorldSquare } from '../../../project/world/validate';
import type { WorldCompiledPlacement } from '../contract';
import { placementCorners, placementLocalOffset } from '../footprint';
import { sampleGridBilinear } from '../noise';

export type Xz = readonly [number, number];

export interface VillageTerrainEnv {
  readonly heights: Float32Array;
  readonly baseHeights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly roadMask: Float32Array;
  readonly roadSurface: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly seaLevel: number;
}

export interface PlannedPlacementEntry {
  readonly placement: WorldCompiledPlacement;
  readonly doorThreshold: Xz;
  readonly span: SourceSpan;
}

export interface PlannedVillage {
  readonly name: string;
  readonly at: Xz;
  readonly radius: number;
  readonly safeZone: number;
  readonly plan: WorldVillagePlan;
  readonly center: WorldVillageCenter;
  readonly dressing: WorldVillageDressing;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  readonly mainAxisDeg: number;
  readonly entries: readonly PlannedPlacementEntry[];
  readonly incomingDirections: readonly Xz[];
  readonly explicitElevation?: number;
  readonly blendWidth: number;
}

export const facingToward = (from: Xz, to: Xz): number => {
  const dx = to[0] - from[0];
  const dz = to[1] - from[1];
  if (Math.hypot(dx, dz) < 1e-6) return 0;
  return ((Math.atan2(dx, dz) * 180) / Math.PI + 360) % 360;
};

export const doorThresholdOf = (
  center: Xz,
  facingDeg: number,
  footprint: readonly [number, number],
  offsetM = 1.5,
): Xz => {
  const rad = (facingDeg * Math.PI) / 180;
  const reach = footprint[1] * 0.5 + offsetM;
  return [center[0] + Math.sin(rad) * reach, center[1] + Math.cos(rad) * reach];
};

export const distToPlacementBox = (
  p: Pick<WorldCompiledPlacement, 'position' | 'facingDeg' | 'footprint'>,
  wx: number,
  wz: number,
): number => {
  const [lx, lz] = placementLocalOffset(p, wx, wz);
  const dx = Math.max(0, Math.abs(lx) - p.footprint[0] * 0.5);
  const dz = Math.max(0, Math.abs(lz) - p.footprint[1] * 0.5);
  return Math.hypot(dx, dz);
};

export const gridCellIndex = (env: VillageTerrainEnv, wx: number, wz: number): number => {
  const half = env.size * 0.5;
  const gx = Math.max(0, Math.min(env.gridSize - 1, Math.round((wx + half) / env.cellSize)));
  const gz = Math.max(0, Math.min(env.gridSize - 1, Math.round((wz + half) / env.cellSize)));
  return gz * env.gridSize + gx;
};

export const isWetCell = (env: VillageTerrainEnv, idx: number): boolean => {
  const h = env.baseHeights[idx]!;
  return h <= env.seaLevel + 0.5 || env.riverMask[idx]! >= 0.12 || env.waterLevel[idx]! >= h - 0.1;
};

export const isPointDryAndInBounds = (
  env: VillageTerrainEnv,
  wx: number,
  wz: number,
  edgeMargin = 1.5,
): boolean => {
  const half = env.size * 0.5 - edgeMargin;
  if (wx < -half || wx >= half || wz < -half || wz >= half) return false;
  return !isWetCell(env, gridCellIndex(env, wx, wz));
};

interface SiteTerrainStats {
  readonly meanH: number;
  readonly minH: number;
  readonly maxH: number;
  readonly relief: number;
  readonly wet: boolean;
  readonly outOfBounds: boolean;
}

const scanFootprintGrid = (
  env: VillageTerrainEnv,
  cx: number,
  cz: number,
  facingDeg: number,
  footprint: readonly [number, number],
  margin: number,
): { readonly wet: boolean; readonly outOfBounds: boolean } => {
  const rad = (facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const hw = footprint[0] * 0.5 + margin;
  const hd = footprint[1] * 0.5 + margin;
  const step = Math.max(1, env.cellSize);
  let wet = false;
  let outOfBounds = false;
  for (let lz = -hd; lz <= hd + 1e-4; lz += step) {
    for (let lx = -hw; lx <= hw + 1e-4; lx += step) {
      const wx = cx + c * lx + s * lz;
      const wz = cz - s * lx + c * lz;
      if (!isInsideWorldSquare(wx, wz, env.size)) outOfBounds = true;
      if (isWetCell(env, gridCellIndex(env, wx, wz))) wet = true;
    }
  }
  return { wet, outOfBounds };
};

export const measureSiteTerrain = (
  env: VillageTerrainEnv,
  cx: number,
  cz: number,
  facingDeg: number,
  footprint: readonly [number, number],
): SiteTerrainStats => {
  const grid = scanFootprintGrid(env, cx, cz, facingDeg, footprint, 1.6);
  const door = doorThresholdOf([cx, cz], facingDeg, footprint, 1.5);
  const inner = [
    [cx, cz] as const,
    ...placementCorners({ position: [cx, 0, cz], facingDeg, footprint }),
  ];
  let sum = 0;
  let minH = Infinity;
  let maxH = -Infinity;
  for (const [x, z] of inner) {
    const h = sampleGridBilinear(env.baseHeights, env.gridSize, env.size, x, z);
    sum += h;
    minH = Math.min(minH, h);
    maxH = Math.max(maxH, h);
  }
  const wet =
    grid.wet ||
    !isInsideWorldSquare(door[0], door[1], env.size) ||
    isWetCell(env, gridCellIndex(env, door[0], door[1]));
  return {
    meanH: sum / inner.length,
    minH,
    maxH,
    relief: maxH - minH,
    wet,
    outOfBounds: grid.outOfBounds || !isInsideWorldSquare(door[0], door[1], env.size),
  };
};
