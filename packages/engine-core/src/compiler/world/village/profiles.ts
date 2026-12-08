import type { WorldDistrictRole, WorldSettlementTier } from '../../../project/world/contract';
import type { WorldParcelKind } from '../contract';

/** Scale and density of a settlement; its street shape comes from `plan` alone. */
interface SettlementTierProfile {
  readonly defaultRadius: number;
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
    defaultRadius: 28,
    defaultFortified: false,
    hasFarmland: true,
    branchLanes: 1,
    maxInfill: 5,
    lotGapM: 5,
    farmPlots: 3,
  },
  village: {
    defaultRadius: 38,
    defaultFortified: false,
    hasFarmland: true,
    branchLanes: 3,
    maxInfill: 12,
    lotGapM: 2,
    farmPlots: 4,
  },
  town: {
    defaultRadius: 54,
    defaultFortified: false,
    hasFarmland: true,
    branchLanes: 6,
    maxInfill: 28,
    lotGapM: 0,
    farmPlots: 4,
  },
  walled_city: {
    defaultRadius: 72,
    defaultFortified: true,
    hasFarmland: true,
    branchLanes: 10,
    maxInfill: 44,
    lotGapM: 0,
    farmPlots: 3,
  },
  metropolis: {
    defaultRadius: 92,
    defaultFortified: true,
    hasFarmland: false,
    branchLanes: 14,
    maxInfill: 64,
    lotGapM: 0,
    farmPlots: 0,
  },
};

export const DISTRICT_PARCEL_KIND: Readonly<Record<WorldDistrictRole, WorldParcelKind>> = {
  citadel_acropolis: 'citadel_lot',
  civic_plaza: 'civic_lot',
  market_ward: 'urban_row',
  artisan_residential: 'urban_row',
  harbor_quay: 'harbor_lot',
  rural_homestead: 'rural_homestead',
  outskirts_farmland: 'farmland_plot',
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
