import { hasSeaShore } from './streetContext';
import { villageProfile, urbanRadius, isExpandedVillage } from './profiles';
import { WORLD_DISTRICTS } from '../../../../../library/sdk/language/world';
import type {
  WorldDistrictRole,
  WorldDistrictNames,
  WorldSettlementTier,
  WorldSettlementSpec,
  WorldVillagePlan,
} from '../../../project/world/contract';
import type { CivilRegime } from '../contract';
import { sampleBaseHeight, type StreetEdge, type VillageTerrainEnv, type Xz } from './contract';

type BuildingDistrict = (typeof FALLBACK_DISTRICTS)[number];

const SHORE_WARD_M = 16;
const HIGH_GROUND_M = 4;

export interface DistrictZoning {
  readonly env: VillageTerrainEnv;
  readonly center: Xz;
  readonly plazaRadius: number;
  readonly plazaElevation: number;
  readonly radius: number;
  readonly tier: WorldSettlementTier;
  readonly plan: WorldVillagePlan;
  readonly regime: CivilRegime;
  readonly waterEdges: readonly (readonly [Xz, Xz])[];
  readonly allowed?: WorldDistrictNames;
}

const infersShoreline = (regime: CivilRegime) => regime !== 'modern_urban';

/** Before hydrology only the original sea boundary is known. */
export const usesShorelineSite = (
  spec: WorldSettlementSpec,
  env: Parameters<typeof hasSeaShore>[0],
): boolean => {
  const declared = spec.village?.districts;
  if (declared) return declared.shoreline !== undefined;
  // Authored-only pads reserve the full building area unless explicitly zoned.
  if (!isExpandedVillage(spec)) return false;
  const { tier, regime, plazaRadius } = villageProfile(spec);
  return (
    infersShoreline(regime) &&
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
const modernUrbanDistricts = (
  z: DistrictZoning,
  dist: number,
  onPlaza: boolean,
  rank: StreetEdge['rank'],
): readonly BuildingDistrict[] => {
  if (onPlaza) return ['civic_plaza', 'citadel_acropolis', 'market_ward', 'artisan_residential'];
  if (rank === 'avenue' || dist <= z.radius * 0.45) {
    return ['citadel_acropolis', 'market_ward', 'civic_plaza', 'artisan_residential'];
  }
  if (rank === 'alley' || rank === 'stepped_alley') {
    return ['market_ward', 'artisan_residential', 'civic_plaza'];
  }
  return ['artisan_residential', 'market_ward', 'citadel_acropolis'];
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
  if (!infersShoreline(z.regime)) return modernUrbanDistricts(z, dist, onPlaza, rank);
  const rural = z.tier === 'hamlet' || z.tier === 'village' || dist >= z.radius * 0.7;
  return [
    ...(isNearWater(z, at) ? (['shoreline'] as const) : []),
    ...(z.plan === 'citadel' && isHighWard(z, at, dist) ? (['citadel_acropolis'] as const) : []),
    ...(onPlaza ? (['civic_plaza'] as const) : []),
    ...(isHighWard(z, at, dist) ? (['citadel_acropolis'] as const) : []),
    ...(busy && !rural ? (['market_ward'] as const) : []),
    ...(rural ? (['rural_homestead'] as const) : []),
    'artisan_residential',
  ];
};

const FALLBACK_DISTRICTS = [
  'artisan_residential',
  'rural_homestead',
  'market_ward',
  'civic_plaza',
  'shoreline',
  'citadel_acropolis',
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
