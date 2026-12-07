import type { WorldDistrictRole, WorldSettlementTier } from '../../../project/world/contract';
import type { WorldParcelKind } from '../contract';

interface SettlementTierProfile {
  readonly tier: WorldSettlementTier;
  readonly defaultRadius: number;
  readonly urbanShare: number;
  readonly ringCount: number;
  readonly defaultFortified: boolean;
  readonly hasFarmland: boolean;
  readonly maxFloors: number;
  readonly blockTargetSpan: number;
}

interface DistrictZoningProfile {
  readonly role: WorldDistrictRole;
  readonly parcelKind: WorldParcelKind;
  readonly frontageRange: readonly [number, number];
  readonly depthRange: readonly [number, number];
  readonly partyGap: number;
  readonly setbackM: number;
  readonly minFloors: number;
  readonly maxFloors: number;
  readonly hasAwning: boolean;
}

export const SETTLEMENT_TIER_PROFILES: Readonly<
  Record<WorldSettlementTier, SettlementTierProfile>
> = {
  hamlet: {
    tier: 'hamlet',
    defaultRadius: 28,
    urbanShare: 0.15,
    ringCount: 0,
    defaultFortified: false,
    hasFarmland: true,
    maxFloors: 2,
    blockTargetSpan: 34,
  },
  village: {
    tier: 'village',
    defaultRadius: 38,
    urbanShare: 0.35,
    ringCount: 0,
    defaultFortified: false,
    hasFarmland: true,
    maxFloors: 2,
    blockTargetSpan: 32,
  },
  town: {
    tier: 'town',
    defaultRadius: 54,
    urbanShare: 0.72,
    ringCount: 1,
    defaultFortified: false,
    hasFarmland: true,
    maxFloors: 3,
    blockTargetSpan: 28,
  },
  walled_city: {
    tier: 'walled_city',
    defaultRadius: 72,
    urbanShare: 0.88,
    ringCount: 1,
    defaultFortified: true,
    hasFarmland: true,
    maxFloors: 5,
    blockTargetSpan: 26,
  },
  metropolis: {
    tier: 'metropolis',
    defaultRadius: 92,
    urbanShare: 0.92,
    ringCount: 2,
    defaultFortified: true,
    hasFarmland: true,
    maxFloors: 16,
    blockTargetSpan: 24,
  },
};

export const DISTRICT_ZONING_PROFILES: Readonly<Record<WorldDistrictRole, DistrictZoningProfile>> =
  {
    citadel_acropolis: {
      role: 'citadel_acropolis',
      parcelKind: 'citadel_lot',
      frontageRange: [8.0, 13.0],
      depthRange: [9, 13],
      partyGap: 1.5,
      setbackM: 1.5,
      minFloors: 4,
      maxFloors: 5,
      hasAwning: false,
    },
    civic_plaza: {
      role: 'civic_plaza',
      parcelKind: 'civic_lot',
      frontageRange: [7.5, 11.5],
      depthRange: [9, 13],
      partyGap: 0.8,
      setbackM: 1.0,
      minFloors: 3,
      maxFloors: 4,
      hasAwning: false,
    },
    market_ward: {
      role: 'market_ward',
      parcelKind: 'urban_row',
      frontageRange: [6.5, 9.5],
      depthRange: [10, 13],
      partyGap: 0.04,
      setbackM: 0,
      minFloors: 2,
      maxFloors: 3,
      hasAwning: true,
    },
    artisan_residential: {
      role: 'artisan_residential',
      parcelKind: 'urban_row',
      frontageRange: [6.0, 9.0],
      depthRange: [9.5, 13],
      partyGap: 0.04,
      setbackM: 0,
      minFloors: 2,
      maxFloors: 4,
      hasAwning: false,
    },
    harbor_quay: {
      role: 'harbor_quay',
      parcelKind: 'harbor_lot',
      frontageRange: [8.0, 12.0],
      depthRange: [10, 14],
      partyGap: 0.4,
      setbackM: 0.5,
      minFloors: 1,
      maxFloors: 2,
      hasAwning: true,
    },
    rural_homestead: {
      role: 'rural_homestead',
      parcelKind: 'rural_homestead',
      frontageRange: [12, 18],
      depthRange: [11, 15],
      partyGap: 3.0,
      setbackM: 2.5,
      minFloors: 1,
      maxFloors: 2,
      hasAwning: false,
    },
    outskirts_farmland: {
      role: 'outskirts_farmland',
      parcelKind: 'farmland_plot',
      frontageRange: [12, 22],
      depthRange: [12, 18],
      partyGap: 2.0,
      setbackM: 2.0,
      minFloors: 1,
      maxFloors: 1,
      hasAwning: false,
    },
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
