import { WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS } from '../../../project/world/limits';
import { resolveCivilRegime } from './regime';
import type {
  WorldDistrictRole,
  WorldSettlementTier,
  WorldVillageSpec,
  WorldSettlementSpec,
} from '../../../project/world/contract';
import type { WorldParcelKind } from '../contract';

/** Scale and density of a settlement; its street shape comes from `plan` alone. */
interface SettlementTierProfile {
  readonly defaultFortified: boolean;
  readonly hasFarmland: boolean;
  /** Side lanes branching off the plan's main streets. */
  readonly branchLanes: number;
  /** Houses the infill may add beyond the authored buildings. */
  readonly maxInfill: number;
  /** Open frontage left between neighbouring infill lots. */
  readonly lotGapM: number;
  /** Crop, orchard and pasture plots worked around the outer lots. */
  readonly farmPlots: number;
}

export const SETTLEMENT_TIER_PROFILES: Readonly<
  Record<WorldSettlementTier, SettlementTierProfile>
> = {
  hamlet: {
    defaultFortified: false,
    hasFarmland: true,
    branchLanes: 1,
    maxInfill: 5,
    lotGapM: 5,
    farmPlots: 3,
  },
  village: {
    defaultFortified: false,
    hasFarmland: true,
    branchLanes: 3,
    maxInfill: 12,
    lotGapM: 2,
    farmPlots: 4,
  },
  town: {
    defaultFortified: false,
    hasFarmland: true,
    branchLanes: 6,
    maxInfill: 28,
    lotGapM: 0,
    farmPlots: 4,
  },
  walled_city: {
    defaultFortified: true,
    hasFarmland: true,
    branchLanes: 10,
    maxInfill: 44,
    lotGapM: 0,
    farmPlots: 3,
  },
  metropolis: {
    defaultFortified: true,
    hasFarmland: false,
    branchLanes: 14,
    maxInfill: 64,
    lotGapM: 0,
    farmPlots: 0,
  },
};

export const FIELD_DISTRICT = 'outskirts_farmland';
export const DISTRICT_PARCEL_KIND: Readonly<Record<WorldDistrictRole, WorldParcelKind>> = {
  citadel_acropolis: 'citadel_lot',
  civic_plaza: 'civic_lot',
  market_ward: 'urban_row',
  artisan_residential: 'urban_row',
  shoreline: 'harbor_lot',
  rural_homestead: 'rural_homestead',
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
  const regime = resolveCivilRegime({
    tier,
    plan: v.plan,
    palette: v.palette,
    explicitPalette: spec.village?.palette !== undefined,
    fortified: v.fortified,
  });
  const basePlaza =
    v.center === 'none' ? 5 : tier === 'walled_city' || tier === 'metropolis' ? 9 : 7;
  const plazaRadius = Math.round(Math.min(basePlaza, Math.max(5, spec.radius * 0.24)));
  return { v, tier, regime, plazaRadius };
};
