import { tagMatcher } from '../../assets/tagQuery';
import { hasSeaShore } from './streetContext';
import { villageProfile, urbanRadius, isExpandedVillage } from './profiles';
import { WORLD_DISTRICTS, districtRoles } from '../../../../../library/sdk/language/world';
import type {
  WorldDistrictRole,
  WorldDistrictNames,
  WorldSettlementTier,
  WorldSettlementSpec,
  WorldVillagePlan,
} from '../../../project/world/contract';
import type { SettlementTheme } from '../contract';
import { sampleBaseHeight, type StreetEdge, type VillageTerrainEnv, type Xz } from './contract';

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
  if (z.theme.features.terraces || z.theme.fortified) return dist <= z.radius * 0.55;
  if (!z.theme.features.skyline && z.theme.features.farmland && dist >= z.radius * 0.7)
    return false;
  return sampleBaseHeight(z.env, at[0], at[1]) - z.plazaElevation >= HIGH_GROUND_M;
};

/** Stepped skyline zoning driven purely by `settlement_theme.features.skyline`. */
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
  const terracedHigh = (z.theme.features.terraces || z.theme.fortified) && isHighWard(z, at, dist);
  const outerBand = Boolean(z.theme.features.farmland) && dist >= z.radius * 0.7;
  return [
    ...(isNearWater(z, at) ? ([districtRoles.shore] as const) : []),
    ...(terracedHigh ? ([districtRoles.high] as const) : []),
    ...(onPlaza ? ([districtRoles.plaza] as const) : []),
    ...(isHighWard(z, at, dist) ? ([districtRoles.high] as const) : []),
    ...(busy && !outerBand ? ([districtRoles.market] as const) : []),
    ...(outerBand ? ([districtRoles.homestead] as const) : []),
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
