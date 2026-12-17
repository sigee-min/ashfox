import { districtRoles } from '../../../../../library/sdk/language/world';
import { WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS } from '../../../project/world/limits';
import type {
  WorldDistrictRole,
  WorldSettlementTier,
  WorldVillageSpec,
  WorldSettlementSpec,
} from '../../../project/world/contract';
import type { WorldParcelKind } from '../contract';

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

export const inferSettlementTier = (
  explicitTier: WorldSettlementTier | undefined,
  buildingCount: number,
  radius: number,
  fortified?: boolean,
): WorldSettlementTier => {
  if (explicitTier) return explicitTier;
  if (fortified) return radius >= 82 ? 'metropolis' : 'walled_city';
  if (radius >= 68) return 'walled_city';
  if (radius >= 48) return 'town';
  if (buildingCount >= 4 || radius >= 30) return 'village';
  return 'hamlet';
};

const defaultVillageSpec = (): WorldVillageSpec => ({
  plan: 'main_street',
  center: 'none',
  dressing: 'low',
  infill: false,
});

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

export const villageProfile = (spec: WorldSettlementSpec) => {
  const v = spec.village ?? defaultVillageSpec();
  const tier = inferSettlementTier(v.tier, spec.buildings.length, spec.radius, v.fortified);
  const basePlaza =
    v.center === 'none' ? 5 : tier === 'walled_city' || tier === 'metropolis' ? 9 : 7;
  const plazaRadius = Math.round(Math.min(basePlaza, Math.max(5, spec.radius * 0.24)));
  return { v, tier, plazaRadius };
};
