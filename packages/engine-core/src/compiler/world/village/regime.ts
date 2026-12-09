import type {
  WorldBridgeStyle,
  WorldRoadSurface,
  WorldSettlementPalette,
  WorldSettlementTier,
  WorldVillagePlan,
} from '../../../project/world/contract';
import { WORLD_ROAD_SURFACES } from '../../../project/world/contract';
import type { CivilRegime } from '../contract';

interface CivilRegimeProfile {
  readonly defaultFortified: boolean;
  readonly hasFarmland: boolean;
  readonly maxGradeSlope: number;
  readonly maxRoadSlope: number;
  readonly streetSurface: WorldRoadSurface;
  readonly avenueSurface: WorldRoadSurface;
  readonly bridgeStyle: WorldBridgeStyle;
  readonly curbHeightM: number;
  readonly allowStaircasesOnMainStreets: boolean;
  readonly allowMedievalProps: boolean;
}

export const CIVIL_REGIME_PROFILES: Readonly<Record<CivilRegime, CivilRegimeProfile>> = {
  rural: {
    defaultFortified: false,
    hasFarmland: true,
    maxGradeSlope: 0.12,
    maxRoadSlope: 0.18,
    streetSurface: 'dirt',
    avenueSurface: 'gravel',
    bridgeStyle: 'timber',
    curbHeightM: 0,
    allowStaircasesOnMainStreets: true,
    allowMedievalProps: true,
  },
  medieval_town: {
    defaultFortified: false,
    hasFarmland: true,
    maxGradeSlope: 0.08,
    maxRoadSlope: 0.18,
    streetSurface: 'cobble',
    avenueSurface: 'stone',
    bridgeStyle: 'arch',
    curbHeightM: 0,
    allowStaircasesOnMainStreets: true,
    allowMedievalProps: true,
  },
  castle_citadel: {
    defaultFortified: true,
    hasFarmland: false,
    maxGradeSlope: 0.14,
    maxRoadSlope: 0.18,
    streetSurface: 'stone',
    avenueSurface: 'stone',
    bridgeStyle: 'arch',
    curbHeightM: 0,
    allowStaircasesOnMainStreets: true,
    allowMedievalProps: true,
  },
  modern_urban: {
    defaultFortified: false,
    hasFarmland: false,
    maxGradeSlope: 0.04,
    maxRoadSlope: 0.08,
    streetSurface: 'asphalt',
    avenueSurface: 'asphalt',
    bridgeStyle: 'girder',
    curbHeightM: 0.18,
    allowStaircasesOnMainStreets: false,
    allowMedievalProps: false,
  },
};

export const surfaceIndexOf = (surface: WorldRoadSurface): number =>
  Math.max(0, WORLD_ROAD_SURFACES.indexOf(surface));

/** Compiled road surface indices beyond authored `WORLD_ROAD_SURFACES` (0..6). */
export const URBAN_ROAD_SURFACE_CODES = {
  asphaltLaneDashed: 7,
  asphaltCrosswalk: 8,
  sidewalkPaver: 9,
  curbStone: 10,
  stormDrainGrate: 11,
  manholeCover: 12,
  treeGrate: 13,
  asphaltLaneDashedX: 14,
  asphaltCrosswalkX: 15,
  laneSolid: 16,
  stopBar: 17,
  medianCurb: 18,
  medianPlanted: 19,
} as const;

/** Derives the single canonical `CivilRegime` from `(tier, plan, palette, fortified)`. */
export const resolveCivilRegime = (input: {
  readonly tier: WorldSettlementTier;
  readonly plan: WorldVillagePlan;
  readonly palette?: WorldSettlementPalette;
  readonly explicitPalette?: boolean;
  readonly fortified?: boolean;
}): CivilRegime => {
  const { tier, plan, palette, explicitPalette, fortified } = input;
  if (palette === 'concrete_glass' || palette === 'modular_alloy') return 'modern_urban';
  if (plan === 'grid' && !explicitPalette && !fortified) return 'modern_urban';
  if (plan === 'citadel' || (fortified === true && palette === 'masonry_slate')) {
    return 'castle_citadel';
  }
  if (tier === 'hamlet') return 'rural';
  return 'medieval_town';
};

/** Resolves effective settlement palette avoiding medieval/modern cross-era mismatches. */
export const resolveEffectivePalette = (
  regime: CivilRegime,
  explicitPalette?: WorldSettlementPalette,
): WorldSettlementPalette => {
  if (explicitPalette) return explicitPalette;
  if (regime === 'modern_urban') return 'concrete_glass';
  if (regime === 'castle_citadel') return 'masonry_slate';
  return 'timber_stone';
};
