import type {
  WorldBridgeStyle,
  WorldRoadSurface,
  WorldSettlementPalette,
  WorldSettlementTier,
  WorldVillagePlan,
} from '../../../project/world/contract';
export { surfaceIndexOf, URBAN_ROAD_SURFACE_CODES } from '../roadSurface';
import type { CivilRegime } from '../contract';

export const MODERN_REGIME = 'modern_urban' satisfies CivilRegime;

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
  [MODERN_REGIME]: {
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

/** Derives the single canonical `CivilRegime` from `(tier, plan, palette, fortified)`. */
export const resolveCivilRegime = (input: {
  readonly tier: WorldSettlementTier;
  readonly plan: WorldVillagePlan;
  readonly palette?: WorldSettlementPalette;
  readonly explicitPalette?: boolean;
  readonly fortified?: boolean;
}): CivilRegime => {
  const { tier, plan, palette, explicitPalette, fortified } = input;
  if (palette === 'concrete_glass' || palette === 'modular_alloy') return MODERN_REGIME;
  if (plan === 'grid' && !explicitPalette && !fortified) return MODERN_REGIME;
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
  if (regime === MODERN_REGIME) return 'concrete_glass';
  if (regime === 'castle_citadel') return 'masonry_slate';
  return 'timber_stone';
};
