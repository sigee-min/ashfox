import type {
  WorldDistrictRole,
  WorldSettlementPalette,
  WorldSettlementTier,
} from '../../../project/world/contract';
import type { WorldParcelKind, WorldSynthArchetype } from '../contract';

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
  readonly preferredArchetype: WorldSynthArchetype;
  readonly hasAwning: boolean;
}

interface ArchitecturalPaletteSpec {
  readonly id: WorldSettlementPalette;
  readonly wallTints: readonly (readonly [number, number, number])[];
  readonly roofTints: readonly (readonly [number, number, number])[];
  readonly civicRoofTint: readonly [number, number, number];
  readonly civicWallTint: readonly [number, number, number];
  readonly roofPitch: number;
  readonly jettyDepth: number;
  readonly floorHeightM: number;
  readonly gableStepChance: number;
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
    maxFloors: 5,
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
      preferredArchetype: 'civic_keep',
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
      preferredArchetype: 'civic_keep',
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
      preferredArchetype: 'rowhouse_gable',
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
      preferredArchetype: 'rowhouse_hip',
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
      preferredArchetype: 'rowhouse_gable',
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
      preferredArchetype: 'rural_homestead',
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
      preferredArchetype: 'rural_homestead',
      hasAwning: false,
    },
  };

export const ARCHITECTURAL_PALETTES: Readonly<
  Record<WorldSettlementPalette, ArchitecturalPaletteSpec>
> = {
  timber_stone: {
    id: 'timber_stone',
    wallTints: [
      [0.86, 0.81, 0.72],
      [0.78, 0.72, 0.62],
      [0.82, 0.76, 0.66],
      [0.72, 0.67, 0.58],
    ],
    roofTints: [
      [0.64, 0.34, 0.24],
      [0.36, 0.4, 0.46],
      [0.56, 0.42, 0.26],
      [0.54, 0.31, 0.25],
    ],
    civicRoofTint: [0.3, 0.36, 0.46],
    civicWallTint: [0.76, 0.74, 0.7],
    roofPitch: 0.78,
    jettyDepth: 0.45,
    floorHeightM: 3.2,
    gableStepChance: 0.35,
  },
  masonry_slate: {
    id: 'masonry_slate',
    wallTints: [
      [0.72, 0.72, 0.74],
      [0.66, 0.68, 0.7],
      [0.78, 0.76, 0.72],
    ],
    roofTints: [
      [0.3, 0.35, 0.42],
      [0.38, 0.42, 0.48],
      [0.46, 0.38, 0.34],
    ],
    civicRoofTint: [0.24, 0.3, 0.4],
    civicWallTint: [0.74, 0.74, 0.76],
    roofPitch: 0.84,
    jettyDepth: 0.3,
    floorHeightM: 3.3,
    gableStepChance: 0.45,
  },
  stucco_tile: {
    id: 'stucco_tile',
    wallTints: [
      [0.92, 0.85, 0.74],
      [0.89, 0.78, 0.64],
      [0.9, 0.87, 0.8],
    ],
    roofTints: [
      [0.74, 0.36, 0.22],
      [0.68, 0.42, 0.24],
      [0.6, 0.3, 0.2],
    ],
    civicRoofTint: [0.72, 0.34, 0.22],
    civicWallTint: [0.92, 0.88, 0.8],
    roofPitch: 0.48,
    jettyDepth: 0.2,
    floorHeightM: 3.2,
    gableStepChance: 0.1,
  },
  concrete_glass: {
    id: 'concrete_glass',
    wallTints: [
      [0.76, 0.78, 0.8],
      [0.64, 0.68, 0.72],
      [0.84, 0.85, 0.86],
    ],
    roofTints: [
      [0.38, 0.42, 0.46],
      [0.44, 0.48, 0.52],
    ],
    civicRoofTint: [0.34, 0.44, 0.56],
    civicWallTint: [0.8, 0.82, 0.84],
    roofPitch: 0.14,
    jettyDepth: 0,
    floorHeightM: 3.4,
    gableStepChance: 0,
  },
  modular_alloy: {
    id: 'modular_alloy',
    wallTints: [
      [0.62, 0.68, 0.74],
      [0.52, 0.58, 0.66],
      [0.72, 0.76, 0.8],
    ],
    roofTints: [
      [0.24, 0.38, 0.48],
      [0.3, 0.34, 0.4],
    ],
    civicRoofTint: [0.22, 0.52, 0.66],
    civicWallTint: [0.72, 0.78, 0.84],
    roofPitch: 0.18,
    jettyDepth: 0.25,
    floorHeightM: 3.5,
    gableStepChance: 0,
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
