import type { TreeSpeciesMeta } from '../treeCatalog';
import type { FixtureCatalog } from './propCatalog';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorldSettlementPalette,
  WorldSettlementTier,
  WorldVillageCenter,
  WorldVillageDressing,
  WorldVillagePlan,
} from '../../../project/world/contract';
import { isInsideWorldSquare } from '../../../project/world/validate';
import type {
  SettlementSite,
  SettlementTheme,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldStreetRank,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldVillagePlacementReport,
} from '../contract';
import type {
  WorldCompiledFarmPlot,
  WorldCompiledFortification,
  WorldCompiledQuay,
  WorldCompiledRetainingWall,
} from '../contractCivil';
import { distToPlacementBox, placementCorners, type PlacementBox } from '../footprint';
import { sampleGridBilinear } from '../noise';

export { distToPlacementBox };

export type Xz = readonly [number, number];

export type StreetObstacleShape =
  | {
      readonly kind: 'crownPit';
      readonly species: TreeSpeciesMeta;
      readonly at: Xz;
      readonly crown: PlacementBox;
      readonly pit: PlacementBox;
    }
  | {
      readonly kind: 'tree';
      readonly species: TreeSpeciesMeta;
      readonly at: Xz;
      readonly radius: number;
    }
  | {
      readonly kind: 'fixture';
      readonly box: PlacementBox;
      readonly blocksCrown: boolean;
      readonly ground: boolean;
    };

export interface VillageTerrainEnv {
  readonly curbProfile?: { readonly height: number; readonly cells: Record<number, number> };
  readonly curbHeightM?: number;
  readonly hasSidewalks?: boolean;
  readonly roadEdge?: SettlementTheme['road']['edge'];
  readonly chunkSize: number;
  readonly growth?: import('../growth').Growth;
  readonly fixtures?: FixtureCatalog;
  readonly propDensity?: number;
  readonly kits?: import('../dressing/kits').DressingKits;
  readonly heights: Float32Array;
  readonly baseHeights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly roadMask: Float32Array;
  readonly roadBindings?: import('../biomeProfiles').RoadBindings;
  readonly roadTiles?: import('../contract').WorldHeightfield['roadTiles'];
  readonly roadSurface: Uint8Array;
  readonly cavePortalMask?: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly seaLevel: number;
}

export type StreetNode = {
  readonly id: string;
  readonly pos: Xz;
  readonly elevation: number;
} & (
  | { readonly kind: 'plaza' | 'gate' | 'junction' | 'quay' | 'acropolis' | 'rural' }
  | { readonly kind: 'attachment'; readonly trunk: StreetEdge; readonly sample: number }
);

export interface StreetEdge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly rank: WorldStreetRank;
  readonly width: number;
  readonly points: readonly Xz[];
  readonly surface: number;
  readonly isStepped: boolean;
}

export interface GateAnchor {
  readonly id: string;
  readonly roadName: string;
  readonly pos: Xz;
  readonly y: number;
  readonly dir: Xz;
  readonly roadWidth: number;
}

export interface StreetGraphPlan {
  readonly nodes: readonly StreetNode[];
  readonly edges: readonly StreetEdge[];
  readonly perimeter: readonly Xz[];
  readonly gates: readonly GateAnchor[];
  readonly vistaAxisDeg: number;
  readonly vistaTarget?: Xz;
  readonly waterEdgePoints: readonly (readonly [Xz, Xz])[];
}

export interface PlannedPlacementEntry {
  readonly placement: WorldCompiledPlacement;
  readonly doorThreshold: Xz;
  /** The compiled building, so dressing can be fixed to walls that are really there. */
  readonly structureRef?: WorldStructureRef;
  readonly span: SourceSpan;
  readonly parcelId?: string;
}

export type GameplayAnchor =
  StreetObstacleShape | { readonly kind: 'point'; readonly at: Xz; readonly radius: number };

export type RoadCoreLock = ArrayLike<number>;

export type BuildingMask = Readonly<Record<number, number | undefined>>;

export interface VillageFootprintMask {
  readonly entries: readonly { readonly placement: WorldCompiledPlacement }[];
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly cells: BuildingMask;
}

export const settlementSite = ({ name, at, radius, safeZone, plazaElevation }: PlannedVillage) => ({
  name,
  at,
  radius,
  safeZone,
  padElevation: plazaElevation,
});
export interface PlannedVillage extends SettlementSite {
  /** The authored `settlement` block, where dressing failures point. */
  readonly span: SourceSpan;

  readonly theme: SettlementTheme;
  readonly plan: WorldVillagePlan;
  readonly center: WorldVillageCenter;
  readonly dressing: WorldVillageDressing;
  readonly propDensity?: number;
  readonly tier: WorldSettlementTier;
  readonly fortified: boolean;
  readonly palette: WorldSettlementPalette;
  readonly infill: boolean;
  readonly plazaCenter: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  readonly mainAxisDeg: number;
  readonly vistaTarget?: Xz;
  readonly streetGraph: StreetGraphPlan;
  readonly parcels: readonly WorldCompiledParcel[];
  readonly entries: readonly PlannedPlacementEntry[];
  readonly retainingWalls: readonly WorldCompiledRetainingWall[];
  readonly fortification?: WorldCompiledFortification;
  readonly quays: readonly WorldCompiledQuay[];
  readonly farmPlots: readonly WorldCompiledFarmPlot[];
  readonly authoredRadius: number;
  readonly placement: Pick<WorldVillagePlacementReport, 'infillCandidates' | 'vacantLots'>;
  /** POIs, cave mouths and landmarks that buildings and props leave standing in the open. */
  readonly anchors: readonly GameplayAnchor[];
  readonly explicitElevation?: number;
  readonly blendWidth: number;
  /** Ground past the radius graded back to natural terrain, so roads can leave the pad. */
  readonly gradeWidth: number;
  readonly footprintMask?: VillageFootprintMask;
  readonly structures?: WorldStructureCatalog;
}

export const snapCardinalDeg = (deg: number): 0 | 90 | 180 | 270 => {
  const norm = (((Math.round(deg / 90) * 90) % 360) + 360) % 360;
  return (norm === 360 ? 0 : norm) as 0 | 90 | 180 | 270;
};

export const snapCardinalDir = (dx: number, dz: number): readonly [number, number] => {
  if (Math.abs(dx) >= Math.abs(dz)) return dx >= 0 ? [1, 0] : [-1, 0];
  return dz >= 0 ? [0, 1] : [0, -1];
};

export const facingToward = (from: Xz, to: Xz): 0 | 90 | 180 | 270 => {
  const dx = to[0] - from[0];
  const dz = to[1] - from[1];
  if (Math.hypot(dx, dz) < 1e-6) return 0;
  return snapCardinalDeg((Math.atan2(dx, dz) * 180) / Math.PI);
};

export const doorThresholdOf = (
  center: Xz,
  facingDeg: number,
  footprint: readonly [number, number],
  offsetM = 1.5,
  structureRef?: WorldStructureRef,
): Xz => {
  const deg = snapCardinalDeg(facingDeg);
  const rad = (deg * Math.PI) / 180;
  const [fx, fz] = [Math.round(Math.sin(rad)), Math.round(Math.cos(rad))];
  const [rx, rz] = [fz, -fx];
  const extra = offsetM > 2.0 ? Math.round(offsetM) : 1;
  const reach = Math.ceil(footprint[1] * 0.5) + extra;
  let latOff = 0;
  const door = structureRef?.doorThresholds?.find((d) => d.wall === 'south');
  if (door && structureRef) {
    const rawLat = Math.round(door.localBlock[0] + 0.5 - structureRef.size[0] * 0.5);
    const maxLat = Math.max(0, Math.floor(footprint[0] * 0.5) - 1);
    latOff = Math.max(-maxLat, Math.min(maxLat, rawLat));
  }
  return [
    Math.round(center[0] + fx * reach + rx * latOff),
    Math.round(center[1] + fz * reach + rz * latOff),
  ];
};

export const gridCellIndex = (
  env: Pick<VillageTerrainEnv, 'gridSize' | 'size' | 'cellSize'>,
  wx: number,
  wz: number,
): number => {
  const half = env.size * 0.5;
  const gx = Math.max(0, Math.min(env.gridSize - 1, Math.round((wx + half) / env.cellSize)));
  const gz = Math.max(0, Math.min(env.gridSize - 1, Math.round((wz + half) / env.cellSize)));
  return gz * env.gridSize + gx;
};

type WetClampEnv = Pick<
  VillageTerrainEnv,
  'baseHeights' | 'riverMask' | 'waterLevel' | 'floodFloor' | 'gridSize' | 'seaLevel'
>;

export const RIVER_BANK_BUFFER_M = 4.0;

export const isSeaCell = (height: number, seaLevel: number): boolean => height <= seaLevel + 0.5;

export const isWetCell = (
  env: Pick<VillageTerrainEnv, 'baseHeights' | 'riverMask' | 'waterLevel' | 'seaLevel'>,
  idx: number,
): boolean => {
  const h = env.baseHeights[idx]!;
  return (
    isSeaCell(h, env.seaLevel) || env.riverMask[idx]! >= 0.12 || env.waterLevel[idx]! >= h - 0.1
  );
};

export const isRiverChannelCell = (
  env: Pick<VillageTerrainEnv, 'baseHeights' | 'riverMask' | 'waterLevel'>,
  idx: number,
): boolean =>
  env.riverMask[idx]! > 0.25 ||
  (env.riverMask[idx]! >= 0.15 && env.waterLevel[idx]! >= env.baseHeights[idx]! - 0.1);

/** Ensures any dry cell bordering a river/water cell stays strictly above neighboring waterLevel + 0.4m and floodFloor. */
export const clampAboveNeighborWater = (env: WetClampEnv, idx: number, h: number): number => {
  if (isWetCell(env, idx)) return h;
  let floorH = h;
  const datum = env.floodFloor?.[idx] ?? -Infinity;
  if (Number.isFinite(datum) && datum > -1e5) {
    floorH = Math.max(floorH, Math.ceil(datum));
  }
  const gx = idx % env.gridSize;
  const gz = (idx - gx) / env.gridSize;
  for (const [dx, dz] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const [nx, nz] = [gx + dx, gz + dz];
    if (nx < 0 || nz < 0 || nx >= env.gridSize || nz >= env.gridSize) continue;
    const nIdx = nz * env.gridSize + nx;
    if (env.riverMask[nIdx]! >= 0.15) {
      floorH = Math.max(floorH, Math.ceil(env.waterLevel[nIdx]! + 0.45));
    }
  }
  return floorH;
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

export const sampleBaseHeight = (env: VillageTerrainEnv, wx: number, wz: number): number =>
  sampleGridBilinear(env.baseHeights, env.gridSize, env.size, wx, wz);

export const distToSegment2d = (p: Xz, a: Xz, b: Xz): number => {
  const vx = b[0] - a[0];
  const vz = b[1] - a[1];
  const len2 = vx * vx + vz * vz;
  const t =
    len2 > 1e-6 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * vx + (p[1] - a[1]) * vz) / len2)) : 0;
  return Math.hypot(p[0] - (a[0] + vx * t), p[1] - (a[1] + vz * t));
};

interface SiteTerrainStats {
  readonly meanH: number;
  readonly minH: number;
  readonly maxH: number;
  readonly relief: number;
  readonly wet: boolean;
  readonly outOfBounds: boolean;
}

const scanFootprintRow = (
  env: VillageTerrainEnv,
  cx: number,
  cz: number,
  c: number,
  s: number,
  lz: number,
  hw: number,
  innerHw: number,
  inZ: boolean,
  step: number,
): { readonly wet: boolean; readonly outOfBounds: boolean } => {
  let wet = false;
  let outOfBounds = false;
  for (let lx = -hw; lx <= hw + 1e-4; lx += step) {
    const wx = cx + c * lx + s * lz;
    const wz = cz - s * lx + c * lz;
    const inFootprint = inZ && Math.abs(lx) <= innerHw + 1e-4;
    if (!isInsideWorldSquare(wx, wz, env.size)) {
      outOfBounds = outOfBounds || inFootprint;
      continue;
    }
    const idx = gridCellIndex(env, wx, wz);
    if (isRiverChannelCell(env, idx) || (inFootprint && isWetCell(env, idx))) wet = true;
  }
  return { wet, outOfBounds };
};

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
  const rBuf = Math.max(margin, RIVER_BANK_BUFFER_M);
  const [hw, hd] = [footprint[0] * 0.5 + rBuf, footprint[1] * 0.5 + rBuf];
  const [innerHw, innerHd] = [footprint[0] * 0.5 + margin, footprint[1] * 0.5 + margin];
  const step = Math.max(1, env.cellSize);
  let wet = false;
  let outOfBounds = false;
  for (let lz = -hd; lz <= hd + 1e-4; lz += step) {
    const row = scanFootprintRow(
      env,
      cx,
      cz,
      c,
      s,
      lz,
      hw,
      innerHw,
      Math.abs(lz) <= innerHd + 1e-4,
      step,
    );
    wet = wet || row.wet;
    outOfBounds = outOfBounds || row.outOfBounds;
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
  const grid = scanFootprintGrid(env, cx, cz, facingDeg, footprint, 1.4);
  const door = doorThresholdOf([cx, cz], facingDeg, footprint, 1.5);
  const inner = [
    [cx, cz] as const,
    ...placementCorners({ position: [cx, 0, cz], facingDeg, footprint }),
  ];
  let sum = 0;
  let minH = Infinity;
  let maxH = -Infinity;
  for (const [x, z] of inner) {
    const h = sampleBaseHeight(env, x, z);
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
