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
  readonly regime: CivilRegime;
  readonly defaultFortified: boolean;
  readonly hasFarmland: boolean;
  readonly mobility: 'pedestrian' | 'vehicular';
  readonly roofStyle: 'pitched' | 'flat_parapet';
  readonly maxGradeSlope: number;
  readonly maxRoadSlope: number;
  readonly streetSurface: WorldRoadSurface;
  readonly avenueSurface: WorldRoadSurface;
  readonly curbSurface: WorldRoadSurface;
  readonly bridgeStyle: WorldBridgeStyle;
  readonly maxFloors: number;
  readonly minSetbackM: number;
  readonly curbHeightM: number;
  readonly allowStaircasesOnMainStreets: boolean;
  readonly allowMedievalProps: boolean;
}

export const CIVIL_REGIME_PROFILES: Readonly<Record<CivilRegime, CivilRegimeProfile>> = {
  rural: {
    regime: 'rural',
    defaultFortified: false,
    hasFarmland: true,
    mobility: 'pedestrian',
    roofStyle: 'pitched',
    maxGradeSlope: 0.12,
    maxRoadSlope: 0.18,
    streetSurface: 'dirt',
    avenueSurface: 'gravel',
    curbSurface: 'gravel',
    bridgeStyle: 'timber',
    maxFloors: 2,
    minSetbackM: 2.5,
    curbHeightM: 0,
    allowStaircasesOnMainStreets: true,
    allowMedievalProps: true,
  },
  medieval_town: {
    regime: 'medieval_town',
    defaultFortified: false,
    hasFarmland: true,
    mobility: 'pedestrian',
    roofStyle: 'pitched',
    maxGradeSlope: 0.08,
    maxRoadSlope: 0.18,
    streetSurface: 'cobble',
    avenueSurface: 'stone',
    curbSurface: 'stone',
    bridgeStyle: 'arch',
    maxFloors: 5,
    minSetbackM: 0,
    curbHeightM: 0,
    allowStaircasesOnMainStreets: true,
    allowMedievalProps: true,
  },
  castle_citadel: {
    regime: 'castle_citadel',
    defaultFortified: true,
    hasFarmland: false,
    mobility: 'pedestrian',
    roofStyle: 'pitched',
    maxGradeSlope: 0.14,
    maxRoadSlope: 0.18,
    streetSurface: 'stone',
    avenueSurface: 'stone',
    curbSurface: 'stone',
    bridgeStyle: 'arch',
    maxFloors: 6,
    minSetbackM: 1.0,
    curbHeightM: 0,
    allowStaircasesOnMainStreets: true,
    allowMedievalProps: true,
  },
  modern_urban: {
    regime: 'modern_urban',
    defaultFortified: false,
    hasFarmland: false,
    mobility: 'vehicular',
    roofStyle: 'flat_parapet',
    maxGradeSlope: 0.04,
    maxRoadSlope: 0.08,
    streetSurface: 'asphalt',
    avenueSurface: 'asphalt',
    curbSurface: 'concrete',
    bridgeStyle: 'girder',
    maxFloors: 16,
    minSetbackM: 1.0,
    curbHeightM: 0.18,
    allowStaircasesOnMainStreets: false,
    allowMedievalProps: false,
  },
};

export const surfaceIndexOf = (surface: WorldRoadSurface): number =>
  Math.max(0, WORLD_ROAD_SURFACES.indexOf(surface));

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
