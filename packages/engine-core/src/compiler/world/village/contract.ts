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
  readonly growth?: import('../flora').Growth;
  readonly fixtures?: FixtureCatalog;
  readonly propDensity?: number;
  readonly kits?: DressingKits;
  readonly heights: Float32Array;
  readonly baseHeights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly floodFloor?: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly roadMask: Float32Array;
  readonly roadBindings?: import('../biome').RoadBindings;
  readonly roadTiles?: import('../contract').WorldHeightfield['roadTiles'];
  readonly roadSurface: Uint8Array;
  readonly cavePortalMask?: Uint8Array;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly seaLevel: number;
}

import { districtRoles, WORLD_DISTRICTS } from '../../../../../library/sdk/language/world';
import type { RecordEntry } from '../../../project/stdlib/records';
import type { SourceSpan } from '../../../project/source/contract';
import type {
  WorldDistrictNames,
  WorldDistrictRole,
  WorldRoadSpec,
  WorldSettlementPalette,
  WorldSettlementSpec,
  WorldSettlementTier,
  WorldSourceUnit,
  WorldTowerStackSpec,
  WorldVillageCenter,
  WorldVillageDressing,
  WorldVillagePlan,
  WorldWaypointRef,
} from '../../../project/world/contract';
import {
  WORLD_HEIGHT_LIMIT,
  WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS,
} from '../../../project/world/limits';
import { failWorldImport, failWorldLayout } from '../../../project/world/parseSpec';
import { isInsideWorldSquare } from '../../../project/world/validate';
import { tagMatcher } from '../../assets/tagQuery';
import type { PlayableLight, StructureOpeningMeta } from '../../structure/contract';
import { structureFrameOffset } from '../../structure/meta/frame';
import type { BuildingTraits } from '../../structure/tiles/catalog';
import type { ThemeLife } from '../biome';
import type {
  BoulevardSection,
  FixtureCatalog,
  SettlementSite,
  SettlementTheme,
  TreeSpeciesMeta,
  WorldCompiledFarmPlot,
  WorldCompiledFortification,
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldCompiledQuay,
  WorldCompiledRetainingWall,
  WorldCompiledSettlement,
  WorldParcelKind,
  WorldPlacementBasement,
  WorldPlacementFrame,
  WorldPlacementStackFrame,
  WorldPlacementStackLevel,
  WorldStreetRank,
  WorldStructureCatalog,
  WorldStructureRef,
  WorldSubterraneanSocket,
  WorldVillagePlacementReport,
} from '../contract';
import {
  distToPlacementBox,
  placementBounds,
  type PlacementBox,
  placementCorners,
  placementWorldDirection,
  placementWorldPoint,
  radiusBounds,
  WorldBoundsIndex,
} from '../footprint';
import { villageProfile } from '../biome';
import { gridWorldCoord, sampleGridBilinear } from '../terrain';
import { ClearanceIndex, groundLayer, isMasonry, isOpenVoxel } from '../footprint';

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

const isSeaCell = (height: number, seaLevel: number): boolean => height <= seaLevel + 0.5;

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

export const FIELD_DISTRICT = districtRoles.fields;

export const DISTRICT_PARCEL_KIND: Readonly<Record<WorldDistrictRole, WorldParcelKind>> = {
  [districtRoles.high]: 'citadel_lot',
  [districtRoles.plaza]: 'civic_lot',
  [districtRoles.market]: 'urban_row',
  [districtRoles.residential]: 'urban_row',
  [districtRoles.shore]: 'harbor_lot',
  [districtRoles.homestead]: districtRoles.homestead,
  [FIELD_DISTRICT]: 'farmland_plot',
};

export const isExpandedVillage = (spec: WorldSettlementSpec): boolean =>
  spec.village !== undefined && spec.village.infill !== false;

export const urbanRadius = (
  spec: WorldSettlementSpec,
  tier: WorldSettlementTier,
  plazaRadius: number,
): number =>
  isExpandedVillage(spec)
    ? Math.max(plazaRadius + 8, Math.min(spec.radius, WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS[tier]))
    : Math.max(8, spec.radius);

type Site = NonNullable<BuildingTraits['policy']>['site'];

const unzoned: Site = {
  side_yard_m: 1,
  back_yard_m: 2,
  setback_m: 1,
  infill: false,
  party_wall: false,
  plaza_rank: undefined,
  districts: [],
  yard: 'none',
};

export const siteProfile = (
  building: BuildingTraits | undefined,
  theme?: SettlementTheme,
): Site => {
  const policy = building?.policy;
  return (theme?.features.dense_sites ? policy?.urban : undefined) ?? policy?.site ?? unzoned;
};

export const districtPenalty = (
  building: BuildingTraits | undefined,
  district: WorldDistrictRole,
  theme?: SettlementTheme,
): number => {
  const { districts } = siteProfile(building, theme);
  const idx = districts.indexOf(district);
  return idx >= 0 ? idx : districts.length + 1;
};

/** Open metres two neighbours keep between their walls; party-wall pairs stand wall to wall. */
export const requiredWallGap = (
  a: { readonly building?: BuildingTraits; readonly facingDeg: number },
  b: { readonly building?: BuildingTraits; readonly facingDeg: number },
  theme?: SettlementTheme,
): number => {
  const [pa, pb] = [siteProfile(a.building, theme), siteProfile(b.building, theme)];
  if (pa.party_wall && pb.party_wall && a.facingDeg === b.facingDeg) return 0;
  return Math.max(1, pa.side_yard_m, pb.side_yard_m);
};

type BuildingDistrict = (typeof FALLBACK_DISTRICTS)[number];

const SHORE_WARD_M = 16;

const HIGH_GROUND_M = 4;

export const districtSelector = (theme: SettlementTheme, [cx, cz]: Xz, radius: number) => {
  if (!theme.districts.length) return undefined;
  const bands = theme.districts.map(({ id, radius: [lo, hi], buildings, height }) => {
    const match = tagMatcher(buildings);
    return {
      id,
      lo: lo * radius,
      hi: hi * radius,
      accepts: (tags: readonly string[], size: number) =>
        (!height || (size >= height[0] && size <= height[1])) && match(tags),
    };
  });
  return ([x, , z]: readonly [number, number, number]) => {
    const distance = Math.hypot(x - cx, z - cz);
    return bands.find((b) => distance >= b.lo && distance <= b.hi);
  };
};

export interface DistrictZoning {
  readonly select?: ReturnType<typeof districtSelector>;
  readonly env: VillageTerrainEnv;
  readonly center: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  readonly radius: number;
  readonly tier: WorldSettlementTier;
  readonly plan: WorldVillagePlan;
  readonly theme: SettlementTheme;
  readonly waterEdges: readonly (readonly [Xz, Xz])[];
  readonly allowed?: WorldDistrictNames;
}

const infersShoreline = (theme: SettlementTheme) => theme.features.shoreline;

/** Before hydrology only the original sea boundary is known. */
export const usesShorelineSite = (
  spec: WorldSettlementSpec,
  env: Parameters<typeof hasSeaShore>[0],
): boolean => {
  const declared = spec.village?.districts;
  if (declared) return declared.shoreline !== undefined;
  // Authored-only pads reserve the full building area unless explicitly zoned.
  if (!isExpandedVillage(spec)) return false;
  const { tier, plazaRadius } = villageProfile(spec);
  const theme = spec.theme!;
  return (
    infersShoreline(theme) &&
    hasSeaShore(
      env,
      [Math.round(spec.at[0]), Math.round(spec.at[1])],
      urbanRadius(spec, tier, plazaRadius),
    )
  );
};

const isNearWater = (z: DistrictZoning, at: Xz): boolean =>
  z.waterEdges.some(
    ([a, b]) =>
      Math.hypot(at[0] - (a[0] + b[0]) * 0.5, at[1] - (a[1] + b[1]) * 0.5) <= SHORE_WARD_M,
  );

const isHighWard = (z: DistrictZoning, at: Xz, dist: number): boolean => {
  if (z.plan === 'citadel') return dist <= z.radius * 0.55;
  if (z.tier === 'hamlet' || z.tier === 'village') return false;
  return sampleBaseHeight(z.env, at[0], at[1]) - z.plazaElevation >= HIGH_GROUND_M;
};

/** Stepped urban skyline zoning: plaza anchor -> arterial/core high-rise -> alley commercial -> mid-rise fabric. */
const skylineDistricts = (
  z: DistrictZoning,
  dist: number,
  onPlaza: boolean,
  rank: StreetEdge['rank'],
): readonly BuildingDistrict[] => {
  if (onPlaza)
    return [
      districtRoles.plaza,
      districtRoles.high,
      districtRoles.market,
      districtRoles.residential,
    ];
  if (rank === 'avenue' || dist <= z.radius * 0.45) {
    return [
      districtRoles.high,
      districtRoles.market,
      districtRoles.plaza,
      districtRoles.residential,
    ];
  }
  if (rank === 'alley' || rank === 'stepped_alley') {
    return [districtRoles.market, districtRoles.residential, districtRoles.plaza];
  }
  return [districtRoles.residential, districtRoles.market, districtRoles.high];
};

/** Districts a spot qualifies for, most specific first, before the authored list filters them. */
const candidateDistricts = (
  z: DistrictZoning,
  at: Xz,
  rank: StreetEdge['rank'],
): readonly BuildingDistrict[] => {
  const dist = Math.hypot(at[0] - z.center[0], at[1] - z.center[1]);
  const onPlaza = dist <= z.plazaRadius + 14;
  const busy = rank === 'avenue' || dist <= z.radius * 0.5;
  if (z.theme.features.skyline) return skylineDistricts(z, dist, onPlaza, rank);
  const rural = z.tier === 'hamlet' || z.tier === 'village' || dist >= z.radius * 0.7;
  return [
    ...(isNearWater(z, at) ? ([districtRoles.shore] as const) : []),
    ...(z.plan === 'citadel' && isHighWard(z, at, dist) ? ([districtRoles.high] as const) : []),
    ...(onPlaza ? ([districtRoles.plaza] as const) : []),
    ...(isHighWard(z, at, dist) ? ([districtRoles.high] as const) : []),
    ...(busy && !rural ? ([districtRoles.market] as const) : []),
    ...(rural ? ([districtRoles.homestead] as const) : []),
    districtRoles.residential,
  ];
};

const FALLBACK_DISTRICTS = [
  districtRoles.residential,
  districtRoles.homestead,
  districtRoles.market,
  districtRoles.plaza,
  districtRoles.shore,
  districtRoles.high,
] as const satisfies readonly WorldDistrictRole[];

const defaults = new Map(WORLD_DISTRICTS.map(({ name, role }) => [role, name]));

export const districtName = (z: DistrictZoning, role: WorldDistrictRole): string =>
  z.allowed?.[role] ?? defaults.get(role)!;

export const allowsDistrict = (z: DistrictZoning, role: WorldDistrictRole): boolean =>
  z.allowed === undefined || z.allowed[role] !== undefined;

export const fallbackBuildingDistrict = (z: DistrictZoning): BuildingDistrict | undefined =>
  FALLBACK_DISTRICTS.find((role) => allowsDistrict(z, role));

/** Zones one street-side spot from its place in the settlement and the authored district list. */
export const districtAt = (
  z: DistrictZoning,
  at: Xz,
  rank: StreetEdge['rank'],
): BuildingDistrict => {
  const role =
    candidateDistricts(z, at, rank).find((d) => allowsDistrict(z, d)) ??
    fallbackBuildingDistrict(z);
  if (!role) throw new Error('Cannot zone a building without an eligible building district');
  return role;
};

/** One building's contribution to the skyline: the district its lot lies in and its height. */
export interface SkylineBuilding {
  readonly districtRole: WorldDistrictRole;
  readonly heightM: number;
}

/** Only parcel-assigned placements participate in district means. */
export const standingSkyline = (
  placements: readonly WorldCompiledPlacement[],
  parcels: readonly WorldCompiledParcel[],
  structures: Readonly<Record<string, WorldStructureRef>>,
): SkylineBuilding[] => {
  const lots = new Map(parcels.map((p) => [p.id, p]));
  return placements.flatMap((p) => {
    const lot = p.parcelId ? lots.get(p.parcelId) : undefined;
    return lot
      ? [
          {
            districtRole: lot.districtRole,
            heightM: placementHeight(p, structures),
          },
        ]
      : [];
  });
};

const SKYLINE_TIERS: readonly (readonly [string, ReadonlySet<WorldDistrictRole>])[] = [
  ['core', new Set([districtRoles.high, districtRoles.plaza])],
  ['ward', new Set([districtRoles.market, districtRoles.residential])],
  ['outer', new Set([districtRoles.homestead, districtRoles.fields])],
];

const SLACK_M = 0.1;

interface SkylineInversion {
  readonly label: string;
  readonly excessM: number;
}

/** Where a district's mean roofline rises above the one it should sit below, centre outwards. */
export const skylineInversions = (
  buildings: readonly SkylineBuilding[],
): readonly SkylineInversion[] => {
  const means = SKYLINE_TIERS.map(([name, roles]) => {
    const tier = buildings.filter((b) => roles.has(b.districtRole));
    return {
      name,
      count: tier.length,
      sum: tier.reduce((total, b) => total + b.heightM, 0),
    };
  });
  return means.slice(1).flatMap((lower, i) => {
    const upper = means[i]!;
    if (upper.count === 0 || lower.count === 0) return [];
    const [hi, lo] = [upper.sum / upper.count, lower.sum / lower.count];
    if (hi + SLACK_M >= lo) return [];
    return [
      {
        label: `${upper.name}(${hi.toFixed(1)}m)<${lower.name}(${lo.toFixed(1)}m)`,
        excessM: lo - hi,
      },
    ];
  });
};

const totalExcess = (buildings: readonly SkylineBuilding[]): number =>
  skylineInversions(buildings).reduce((sum, i) => sum + i.excessM, 0);

/** True when adding `next` leaves the skyline no more inverted than it already is. */
export const keepsSkyline = (
  standing: readonly SkylineBuilding[],
  next: SkylineBuilding,
): boolean => totalExcess([...standing, next]) <= totalExcess(standing) + 1e-9;

/** Voxel rows one above-ground module occupies: its evaluated grid height, else its declared height. */
const moduleHeight = (ref: WorldStructureRef): number => ref.grid?.size[1] ?? ref.size[1];

/** Top Y of a podium relative to its frame (`y = 0`), accounting for subterranean `originY < 0`. */
export const structureTop = (ref: WorldStructureRef): number =>
  moduleHeight(ref) + (ref.grid?.originY ?? 0);

const resolveModule = (
  name: string,
  structures: WorldStructureCatalog,
  tower: WorldTowerStackSpec,
  file: string,
): WorldStructureRef =>
  structures.get(name) ??
  failWorldImport(file, tower.span, 'resolved tower module import', name, [...structures.keys()]);

const footprintMismatch = (
  file: string,
  tower: WorldTowerStackSpec,
  expected: string,
  actual: string,
): never => failWorldLayout(file, tower.span, expected, actual);

/** Crown and every shaft repeat share exactly one footprint. */
const assertSharedFootprint = (
  shaft: WorldStructureRef,
  name: string,
  ref: WorldStructureRef,
  tower: WorldTowerStackSpec,
  file: string,
): void => {
  if (ref.size[0] === shaft.size[0] && ref.size[2] === shaft.size[2]) return;
  footprintMismatch(
    file,
    tower,
    `tower module footprint ${shaft.size[0]}x${shaft.size[2]} (shaft)`,
    `${name} ${ref.size[0]}x${ref.size[2]}`,
  );
};

/**
 * The podium has the shaft's depth and may be wider along its width axis; an explicit integer
 * `anchor` then places the shaft inside it. Returns the shaft/crown frame on the podium.
 */
const podiumStackFrame = (
  podium: WorldStructureRef,
  shaft: WorldStructureRef,
  tower: WorldTowerStackSpec,
  file: string,
): WorldPlacementStackFrame => {
  const [pw, , pd] = podium.size;
  const [sw, , sd] = shaft.size;
  if (pd !== sd || pw < sw) {
    footprintMismatch(file, tower, `podium ${pw}x${pd} containing shaft`, `shaft ${sw}x${sd}`);
  }
  const anchor = tower.anchor ?? (pw === sw ? 0 : undefined);
  if (anchor === undefined || !Number.isInteger(anchor) || anchor < 0 || anchor + sw > pw) {
    footprintMismatch(
      file,
      tower,
      `integer tower anchor in 0..${pw - sw} (podium ${pw} wide, shaft ${sw})`,
      `${anchor ?? 'missing'}`,
    );
  }
  return { offsetX: anchor! + sw / 2 - pw / 2, footprint: [sw, sd] };
};

const assertAboveGroundModule = (
  name: string,
  ref: WorldStructureRef,
  tower: WorldTowerStackSpec,
  file: string,
): void => {
  const originY = ref.grid?.originY ?? 0;
  if (originY >= 0) return;
  failWorldLayout(
    file,
    tower.span,
    'above-ground tower module (originY >= 0)',
    `${name} originY=${originY}`,
  );
};

export interface ResolvedTowerStack {
  readonly levels: readonly WorldPlacementStackLevel[];
  readonly totalHeight: number;
  readonly frame: WorldPlacementStackFrame;
  readonly file: string;
}

/**
 * Resolves a `tower` entry into its ordered module stack above the podium: `floors` repeats of
 * the shaft at the shaft's own height, then the crown. Shaft and crown share one footprint the
 * podium contains (same depth, anchored along its width); they must not extend below `y = 0`.
 */
export const resolveTowerStack = (
  tower: WorldTowerStackSpec,
  podium: WorldStructureRef,
  structures: WorldStructureCatalog,
  file: string,
): ResolvedTowerStack => {
  const shaft = resolveModule(tower.shaft, structures, tower, file);
  const crown = resolveModule(tower.crown, structures, tower, file);
  const frame = podiumStackFrame(podium, shaft, tower, file);
  assertSharedFootprint(shaft, tower.crown, crown, tower, file);
  assertAboveGroundModule(tower.shaft, shaft, tower, file);
  assertAboveGroundModule(tower.crown, crown, tower, file);
  const levels: WorldPlacementStackLevel[] = [];
  let y = structureTop(podium);
  for (let floor = 0; floor < tower.floors; floor += 1) {
    levels.push({ structure: shaft.id, yOffset: y });
    y += moduleHeight(shaft);
  }
  const top = { structure: crown.id, yOffset: y };
  levels.push(top);
  return { levels, totalHeight: levelTop(top, crown), frame, file };
};

/** Single authority for tower height limits: enforces placed top Y <= `WORLD_HEIGHT_LIMIT`. */
export const assertTowerHeight = (
  placementY: number,
  stackTotalHeight: number,
  span: SourceSpan,
  file: string,
): void => {
  const topY = placementY + stackTotalHeight;
  if (topY <= WORLD_HEIGHT_LIMIT) return;
  failWorldLayout(file, span, `tower height <= ${WORLD_HEIGHT_LIMIT}`, `${topY}`);
};

const levelTop = (level: WorldPlacementStackLevel, ref: WorldStructureRef): number =>
  level.yOffset + moduleHeight(ref);

type Structures = Readonly<Record<string, WorldStructureRef>>;

/** Metres above the placement frame, independent of terrain and authored vertical offsets. */
export const placementHeight = (
  p: Pick<WorldCompiledPlacement, 'structure' | 'stack'>,
  structures: Structures,
): number => {
  const top = p.stack?.levels.at(-1);
  if (p.stack && !top) throw new Error('Empty placement stack');
  const id = top?.structure ?? p.structure;
  const ref = structures[id];
  if (!ref) throw new Error(`Missing height for structure ${id}`);
  return top ? levelTop(top, ref) : structureTop(ref);
};

export const placementRoofY = (p: WorldCompiledPlacement, structures: Structures): number =>
  p.position[1] + placementHeight(p, structures);

const stackModulePlacement = (
  p: WorldCompiledPlacement,
  frame: WorldPlacementStackFrame,
  level: WorldPlacementStackLevel,
  index: number,
): WorldCompiledPlacement => {
  const [dx, , dz] = placementWorldDirection(p, [frame.offsetX, 0, 0]);
  return {
    settlement: p.settlement,
    structure: level.structure,
    ...(p.building ? { building: p.building } : {}),
    alias: `${p.alias}/${index + 1}`,
    position: [p.position[0] + dx, p.position[1] + level.yOffset, p.position[2] + dz],
    facingDeg: p.facingDeg,
    footprint: frame.footprint,
    padElevation: p.padElevation,
    maxClearanceDelta: p.maxClearanceDelta,
    ...(p.parcelId ? { parcelId: p.parcelId } : {}),
  };
};

const STACKED = new WeakMap<readonly WorldCompiledPlacement[], readonly WorldCompiledPlacement[]>();

/**
 * Every structure frame a settlement stamps: each placement followed by its tower modules, lifted
 * from the placement's final frame. Geometry consumers (voxels, colliders, trims, windows) read
 * this one expansion so a tower is exactly the sum of its module placements.
 */
export const stackedPlacements = (
  placements: readonly WorldCompiledPlacement[],
): readonly WorldCompiledPlacement[] => {
  const hit = STACKED.get(placements);
  if (hit) return hit;
  const out = placements.flatMap((p) => {
    const { stack } = p;
    return stack
      ? [p, ...stack.levels.map((level, i) => stackModulePlacement(p, stack.frame, level, i))]
      : [p];
  });
  STACKED.set(placements, out);
  return out;
};

type Grid = NonNullable<WorldStructureRef['grid']>;

const streetDoors = (grid: Grid): readonly StructureOpeningMeta[] =>
  grid.openings.filter(
    (o) => o.kind === 'door' && o.wall === 'south' && o.from[1] === groundLayer(grid) + 1,
  );

const spanOf = (from: number, to: number): readonly number[] =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

/**
 * Where a street door's sill stands a block above the ground with nothing to climb, as cell centres
 * in the structure frame.
 */
export const missingDoorSteps = (ref: WorldStructureRef): readonly Xz[] => {
  const { grid } = ref;
  if (!grid) return [];
  const [ox, , oz] = structureFrameOffset(grid);
  const y = groundLayer(grid);
  return streetDoors(grid).flatMap((door) => {
    const z = door.to[2] + 1;
    return spanOf(door.from[0], door.to[0])
      .filter((x) => isOpenVoxel(grid, x, y, z) && isOpenVoxel(grid, x, y + 1, z))
      .map((x): Xz => [x + 0.5 + ox, z + 0.5 + oz]);
  });
};

/** Blocks above the ground a sign bracket is let into, clear of heads passing below. */
const BRACKET_LAYER = 3;

/** Depth of the wall a passer-by sees at one column: the first block back from the street. */
const streetFace = (grid: Grid, x: number, y: number): number => {
  for (let z = grid.size[2] - 1; z >= 0; z -= 1) if (!isOpenVoxel(grid, x, y, z)) return z;
  return -1;
};

/**
 * Points on the front wall face that can carry a hanging sign, nearest the street door first, in
 * the structure frame: solid behind the bracket, open where the board swings, and in plain view.
 */
export const frontFaces = (
  ref: WorldStructureRef,
  height: number,
  target: number,
): readonly Xz[] => {
  const { grid } = ref;
  if (!grid) return [];
  const [ox, oy, oz] = structureFrameOffset(grid);
  const layer = Math.ceil(height - oy) - 1;
  return spanOf(0, grid.size[0] - 1)
    .flatMap((x) => {
      const z = streetFace(grid, x, layer);
      return z >= 0 && isMasonry(ref, grid, x, layer, z)
        ? [[x + 0.5 + ox, z + 1 + oz] as const]
        : [];
    })
    .sort(([a], [b]) => Math.abs(a - target) - Math.abs(b - target));
};

export const signMounts = (ref: WorldStructureRef): readonly Xz[] => {
  const { grid } = ref;
  const door = grid && streetDoors(grid)[0];
  if (!door) return [];
  const [ox, , oz] = structureFrameOffset(grid);
  const y = groundLayer(grid) + BRACKET_LAYER;
  const doorX = (door.from[0] + door.to[0]) * 0.5;
  return spanOf(0, grid.size[0] - 1)
    .filter((x) => x < door.from[0] || x > door.to[0])
    .sort((a, b) => Math.abs(a - doorX) - Math.abs(b - doorX) || a - b)
    .flatMap((x) => {
      const z = streetFace(grid, x, y);
      const hangs = isMasonry(ref, grid, x, y, z) && streetFace(grid, x, y - 1) <= z;
      return hangs ? [[x + 0.5 + ox, z + 1 + oz] as const] : [];
    });
};

/** Computes world-space basement AABBs for a placed structure. */
export const buildPlacementBasements = (
  alias: string,
  footprint: readonly [number, number],
  structureRef: WorldStructureRef | undefined,
  frame: WorldPlacementFrame,
  padElevation: number,
): readonly WorldPlacementBasement[] => {
  const out: WorldPlacementBasement[] = [];
  const [x, y, z] = frame.position;
  const { facingDeg } = frame;
  for (const v of structureRef?.subterraneanVolumes ?? []) {
    const lcx = (v.min[0] + v.max[0]) * 0.5;
    const lcz = (v.min[2] + v.max[2]) * 0.5;
    const [cx, , cz] = placementWorldPoint(frame, [lcx, 0, lcz]);
    out.push({
      alias,
      center: [cx, cz],
      facingDeg,
      halfExtents: [
        Math.max(0.5, (v.max[0] - v.min[0]) * 0.5),
        Math.max(0.5, (v.max[2] - v.min[2]) * 0.5),
      ],
      minY: y + v.min[1],
      maxY: y + v.max[1],
    });
  }
  if (out.length === 0 && y < padElevation - 0.5) {
    out.push({
      alias,
      center: [x, z],
      facingDeg,
      halfExtents: [footprint[0] * 0.5, footprint[1] * 0.5],
      minY: y,
      maxY: padElevation,
    });
  }
  return out;
};

/** Computes world-space subterranean docking sockets for a placed structure. */
export const buildPlacementSubSockets = (
  alias: string,
  structureRef: WorldStructureRef | undefined,
  frame: WorldPlacementFrame,
): readonly WorldSubterraneanSocket[] => {
  const socks = structureRef?.subterraneanSockets;
  if (!socks?.length) return [];
  return socks.map((sk) => {
    const [nx, , nz] = placementWorldDirection(frame, sk.normal);
    return {
      placementAlias: alias,
      id: sk.id,
      position: placementWorldPoint(frame, sk.position),
      outwardDir: [nx, nz],
    };
  });
};

export interface IncomingRoadRef {
  readonly roadName: string;
  readonly dir: Xz;
  readonly width: number;
}

interface Approach {
  readonly roadName: string;
  readonly width: number;
  readonly target: Xz;
}

export class SettlementKeepouts {
  private readonly sites = new WorldBoundsIndex<{ name: string; at: Xz; radius: number }>();
  add(name: string, at: Xz, radius: number): void {
    this.sites.add(radiusBounds(...at, radius), { name, at, radius });
  }
  hits(box: PlacementBox, own: string): boolean {
    return this.sites.some(
      placementBounds(box),
      (s) => s.name !== own && distToPlacementBox(box, ...s.at) < s.radius,
    );
  }
}

const directions = (approaches: readonly Approach[], center: Xz): IncomingRoadRef[] => {
  const out: IncomingRoadRef[] = [];
  for (const { target, roadName, width } of approaches) {
    const dx = target[0] - center[0];
    const dz = target[1] - center[1];
    const len = Math.hypot(dx, dz);
    if (len > 1e-3) out.push({ roadName, width, dir: [dx / len, dz / len] });
  }
  return out;
};

const indexPath = (
  path: WorldRoadSpec,
  resolve: (ref: WorldWaypointRef) => Xz | undefined,
  approaches: Map<string, Approach[]>,
  corridors: ClearanceIndex,
) => {
  const refs = [path.from, ...path.through, path.to];
  const points = refs.map(resolve);
  // Through anchors receive both directions, but only endpoints own the corridor.
  const owners = [path.from, path.to].flatMap((r) => (r.kind === 'anchor' ? [r.name] : []));
  let previous: Xz | undefined;
  refs.forEach((ref, i) => {
    const point = points[i];
    if (!point) return;
    if (previous)
      corridors.add({ a: previous, b: point, halfClear: path.width * 0.5 + 4.5, owners });
    previous = point;
    if (ref.kind !== 'anchor') return;
    const list = approaches.get(ref.name);
    if (!list) return;
    for (const target of [points[i - 1], points[i + 1]]) {
      if (target) list.push({ roadName: path.name, width: path.width, target });
    }
  });
};

export interface PlanningContext {
  readonly settlements: ReadonlyMap<string, Xz>;
  readonly keepouts: Pick<SettlementKeepouts, 'hits'>;
  readonly corridors: Pick<ClearanceIndex, 'hits'>;
  readonly incoming: (name: string, center: Xz) => readonly IncomingRoadRef[];
}

const buildContext = (source: WorldSourceUnit): PlanningContext => {
  const settlements = new Map<string, Xz>();
  const approaches = new Map<string, Approach[]>();
  const keepouts = new SettlementKeepouts();
  for (const { name, at, radius } of source.settlements) {
    settlements.set(name, at);
    approaches.set(name, []);
    keepouts.add(name, at, radius);
  }
  const regions = new Map(source.regions.map((r) => [r.name, r.at]));
  const resolve = (r: WorldWaypointRef) =>
    r.kind === 'point' ? r.at : (settlements.get(r.name) ?? regions.get(r.name));
  const corridors = new ClearanceIndex();
  for (const road of source.roads) indexPath(road, resolve, approaches, corridors);
  for (const route of source.routes)
    if (route.kind !== 'ferry') indexPath(route, resolve, approaches, corridors);
  for (const br of source.bridges) {
    const halfClear = br.span * 0.5 + (br.width ?? 6) * 0.5 + 3;
    corridors.add({ a: br.at, b: br.at, halfClear, owners: [] });
  }
  return {
    settlements,
    keepouts,
    corridors,
    incoming: (name: string, center: Xz) => directions(approaches.get(name) ?? [], center),
  };
};

// Only immutable source geometry is shared. Each plan resolves directions from its adjusted plaza.
const contexts = new WeakMap<WorldSourceUnit, PlanningContext>();

export const planningContext = (source: WorldSourceUnit) => {
  let context = contexts.get(source);
  if (!context) {
    context = buildContext(source);
    contexts.set(source, context);
  }
  return context;
};

/** Settlement reach: the authored radius, widened only by explicitly positioned buildings. */
export const settlementReach = (
  spec: WorldSettlementSpec,
  plazaCenter: Xz,
  entries: readonly PlannedPlacementEntry[],
): number => {
  const placedReach = entries
    .filter((e) => !e.parcelId && !isExpandedVillage(spec))
    .map(
      ({ placement: p }) =>
        Math.hypot(p.position[0] - plazaCenter[0], p.position[2] - plazaCenter[1]) +
        Math.hypot(p.footprint[0], p.footprint[1]) * 0.5 +
        2,
    );
  return Math.round(Math.max(spec.radius, ...placedReach));
};

/** Constructs a street graph edge with automatic stepped-alley detection on steep gradients. */
const subdividePath = (verts: readonly Xz[], stepM: number): readonly Xz[] => {
  const out: Xz[] = [[Math.round(verts[0]![0]), Math.round(verts[0]![1])]];
  for (let s = 1; s < verts.length; s += 1) {
    const [p, q] = [verts[s - 1]!, verts[s]!];
    const segs = Math.max(1, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / stepM));
    for (let i = 1; i <= segs; i += 1) {
      const t = i / segs;
      const pt: Xz = [Math.round(p[0] + (q[0] - p[0]) * t), Math.round(p[1] + (q[1] - p[1]) * t)];
      const last = out[out.length - 1]!;
      if (pt[0] !== last[0] || pt[1] !== last[1]) out.push(pt);
    }
  }
  return out;
};

export const makeStreetEdge = (
  env: VillageTerrainEnv,
  id: string,
  fromId: string,
  toId: string,
  rank: StreetEdge['rank'],
  width: number,
  path: readonly Xz[],
  surface: number,
  opts?: {
    readonly allowStepped?: boolean;
    readonly startElev?: number;
    readonly endElev?: number;
  },
): StreetEdge => {
  const [a, b] = [path[0]!, path[path.length - 1]!];
  const len = Math.max(1, Math.hypot(b[0] - a[0], b[1] - a[1]));
  const elevA = opts?.startElev ?? sampleBaseHeight(env, a[0], a[1]);
  const elevB = opts?.endElev ?? sampleBaseHeight(env, b[0], b[1]);
  const dh = Math.abs(elevB - elevA);
  const allowStepped = opts?.allowStepped ?? true;
  const stepped = allowStepped && (rank === 'stepped_alley' || (dh >= 2.0 && dh / len > 0.16));
  return {
    id,
    fromId,
    toId,
    rank: stepped && rank !== 'avenue' ? 'stepped_alley' : rank,
    width,
    points: subdividePath(path, Math.max(1, Math.round(env.cellSize))),
    surface,
    isStepped: stepped,
  };
};

const SHORE_SAMPLE_STEP = 6;
const SHORE_EDGE_LIMIT = 18;
const SHORE_PAIR_OFFSETS = [
  [SHORE_SAMPLE_STEP, 0],
  [0, SHORE_SAMPLE_STEP],
] as const;

interface ShoreTerrain {
  readonly size: number;
  readonly wetAt: (x: number, z: number) => boolean;
}

const isShorePair = (
  env: ShoreTerrain,
  wet: boolean,
  wx: number,
  wz: number,
  nx: number,
  nz: number,
): boolean => {
  if (!isInsideWorldSquare(nx, nz, env.size)) return false;
  if (wet === env.wetAt(nx, nz)) return false;
  return isInsideWorldSquare(wet ? nx : wx, wet ? nz : wz, env.size - 6);
};

const scanShoreEdgesAt = (
  env: ShoreTerrain,
  center: Xz,
  dx: number,
  dz: number,
  scanR: number,
  edges: (readonly [Xz, Xz])[],
): void => {
  const distance = Math.hypot(dx, dz);
  if (distance > scanR + SHORE_SAMPLE_STEP) return;
  const wx = center[0] + dx;
  const wz = center[1] + dz;
  if (!isInsideWorldSquare(wx, wz, env.size)) return;
  const wet = env.wetAt(wx, wz);
  if (!wet && distance > scanR) return;
  for (const [ox, oz] of SHORE_PAIR_OFFSETS) {
    const nx = wx + ox;
    const nz = wz + oz;
    if (!isShorePair(env, wet, wx, wz, nx, nz)) continue;
    if (wet && Math.hypot(dx + ox, dz + oz) > scanR) continue;
    const mx = (wx + nx) * 0.5;
    const mz = (wz + nz) * 0.5;
    const tx = oz * 0.5;
    const tz = ox * 0.5;
    edges.push([
      [mx - tx, mz - tz],
      [mx + tx, mz + tz],
    ]);
    if (edges.length === SHORE_EDGE_LIMIT) return;
  }
};

const scanShore = (
  env: ShoreTerrain,
  center: Xz,
  scanR: number,
  limit: number,
): readonly (readonly [Xz, Xz])[] => {
  const edges: (readonly [Xz, Xz])[] = [];
  const first = -scanR - SHORE_SAMPLE_STEP;
  for (let dz = first; dz <= scanR; dz += SHORE_SAMPLE_STEP) {
    for (let dx = first; dx <= scanR; dx += SHORE_SAMPLE_STEP) {
      scanShoreEdgesAt(env, center, dx, dz, scanR, edges);
      if (edges.length >= limit) return edges;
    }
  }
  return edges;
};

export const detectWaterShoreEdges = (env: VillageTerrainEnv, center: Xz, radius: number) =>
  scanShore(
    { size: env.size, wetAt: (x, z) => isWetCell(env, gridCellIndex(env, x, z)) },
    center,
    radius + 14,
    SHORE_EDGE_LIMIT,
  );

const hasSeaShore = (
  env: Pick<VillageTerrainEnv, 'size' | 'gridSize' | 'cellSize' | 'heights' | 'seaLevel'>,
  center: Xz,
  radius: number,
) =>
  scanShore(
    {
      size: env.size,
      wetAt: (x, z) => isSeaCell(env.heights[gridCellIndex(env, x, z)]!, env.seaLevel),
    },
    center,
    radius,
    1,
  ).length > 0;

/** Whole-degree heading from one point to another, 0 along +Z. */
export const headingDeg = ([ax, az]: Xz, [bx, bz]: Xz): number =>
  (Math.round((Math.atan2(bx - ax, bz - az) * 180) / Math.PI) + 360) % 360;

/** Linearly interpolates the graded centerline elevation at `station` along the boulevard. */
export const sampleBoulevardGradeY = (
  profile: readonly { readonly station: number; readonly y: number }[],
  station: number,
): number => {
  if (profile.length === 0) return 0;
  if (station <= profile[0]!.station) return profile[0]!.y;
  const last = profile[profile.length - 1]!;
  if (station >= last.station) return last.y;
  const span = last.station - profile[0]!.station;
  const approxIdx = Math.min(
    profile.length - 2,
    Math.max(
      0,
      Math.floor(((station - profile[0]!.station) / Math.max(1e-6, span)) * (profile.length - 1)),
    ),
  );
  const a = profile[approxIdx]!;
  const b = profile[approxIdx + 1]!;
  const t = (station - a.station) / Math.max(1e-6, b.station - a.station);
  return a.y + (b.y - a.y) * Math.max(0, Math.min(1, t));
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
      const t =
        len2 > 1e-8 ? Math.max(0, Math.min(1, ((wx - ax) * vx + (wz - az) * vz) / len2)) : 0;
      const dist = Math.hypot(wx - (ax + vx * t), wz - (az + vz * t));
      if (dist < minDistance || dist > maxDistance) continue;
      paint(row + gx, dist, t, ((wz - az) * vx - (wx - ax) * vz) / (len || 1));
    }
  }
  return len;
};

export type StreetProbe = (at: Xz) => { readonly dist: number; readonly elev: number };

export interface CorridorSite {
  readonly section: BoulevardSection;
  readonly name: string;
  readonly radius: number;
  readonly theme: SettlementTheme;
  readonly placements: WorldCompiledSettlement['placements'];
  readonly corridors: ThemeLife['corridors'];
}

export interface LitBuilding {
  readonly placement: WorldCompiledPlacement;
  readonly grid: NonNullable<WorldStructureRef['grid']>;
  readonly lights: readonly PlayableLight[];
}

export type Kit = RecordEntry<'dressing_kit'>['value'];
export type Request = Kit['items'][number] & { readonly family?: string; readonly asset: string };
export interface DressingRule {
  readonly zone: Kit['zone'];
  readonly crop?: string;
  readonly match: (tags: readonly string[]) => boolean;
  readonly tier: NonNullable<Kit['when']>['tier'];
  readonly items: readonly Request[];
  readonly budget: number;
}
export type DressingKits = ReadonlyMap<string, DressingRule>;
