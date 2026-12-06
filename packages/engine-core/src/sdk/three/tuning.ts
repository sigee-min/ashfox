import {
  SDK_DEFAULT_ATMO_TUNING,
  SDK_DEFAULT_WATER_TUNING,
  type AshfoxAtmoTuningSpec,
} from '../../../../../library/sdk/three/v185/tuning';
import {
  ASHFOX_REFL_DETAIL_LAYER,
  ASHFOX_WATER_COMPOSITE_LAYER,
  DEFAULT_ASHFOX_SETTINGS,
  WORLD_ATMO_TUNING,
  WORLD_WATER_TUNING,
} from '../../settings';
import { VFX_RUNTIME_BLEND } from '../../vfx/blendRuntime';
import { ENCOUNTER_SEED_MIX, ENCOUNTER_XORSHIFT } from '../encounterRoll';

interface WorldGradeShaderSpec {
  readonly name: string;
  readonly vibrance: number;
  readonly contrast: number;
  readonly shadowTint: string;
  readonly highlightTint: string;
  readonly vignette: number;
  readonly bloomStrength: number;
  readonly bloomRadius: number;
  readonly bloomThreshold: number;
  readonly gtaoRadius: number;
  readonly gtaoDistanceExponent: number;
  readonly gtaoThickness: number;
  readonly gtaoScale: number;
  readonly gtaoSamples: number;
  readonly gtaoDistanceFalloff: number;
  readonly gtaoBlendIntensity: number;
  readonly acesExposure: number;
}

const buildWorldGradeShaderSpec = (
  atmo: AshfoxAtmoTuningSpec = WORLD_ATMO_TUNING,
): WorldGradeShaderSpec =>
  Object.freeze({
    name: 'AshfoxWorldGradeShader',
    vibrance: atmo.gradeVibrance,
    contrast: atmo.gradeContrast,
    shadowTint: atmo.gradeShadowTint,
    highlightTint: atmo.gradeHighlightTint,
    vignette: atmo.gradeVignette,
    bloomStrength: atmo.bloomStrength,
    bloomRadius: atmo.bloomRadius,
    bloomThreshold: atmo.bloomThreshold,
    gtaoRadius: atmo.gtaoRadius,
    gtaoDistanceExponent: atmo.gtaoDistanceExponent,
    gtaoThickness: atmo.gtaoThickness,
    gtaoScale: atmo.gtaoScale,
    gtaoSamples: atmo.gtaoSamples,
    gtaoDistanceFalloff: atmo.gtaoDistanceFalloff,
    gtaoBlendIntensity: atmo.gtaoBlendIntensity,
    acesExposure: atmo.acesExposure,
  });

export const WORLD_GRADE_SHADER_SPEC: WorldGradeShaderSpec = buildWorldGradeShaderSpec();

const pickKnownKeys = <T extends object>(source: object, template: T): Record<string, unknown> => {
  const src = source as Readonly<Record<string, unknown>>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(template)) out[key] = src[key];
  return out;
};

/** Emit generated tuning constants & interfaces replacing library `tuning.ts` during SDK assembly. */
export const buildThreeTuningSection = (tuningSource: string): string => {
  const interfacesEnd = tuningSource.indexOf('export const ASHFOX_REFL_DETAIL_LAYER');
  const typeDecls = interfacesEnd > 0 ? tuningSource.slice(0, interfacesEnd).trimEnd() : '';
  const blendObj = Object.fromEntries(
    Object.entries(VFX_RUNTIME_BLEND).map(([mode, b]) => [mode, b.three]),
  );
  const atmo = pickKnownKeys(WORLD_ATMO_TUNING, SDK_DEFAULT_ATMO_TUNING);
  const water = pickKnownKeys(WORLD_WATER_TUNING, SDK_DEFAULT_WATER_TUNING);
  return [
    typeDecls,
    `export const ASHFOX_REFL_DETAIL_LAYER = ${ASHFOX_REFL_DETAIL_LAYER};`,
    `export const ASHFOX_WATER_COMPOSITE_LAYER = ${ASHFOX_WATER_COMPOSITE_LAYER};`,
    'export const DEFAULT_LOD_DISTANCES: readonly [number, number, number] = [0, 18, 45];',
    'export const ANIM_CULL_DISTANCE = 80;',
    `export const ENCOUNTER_SEED_MIX = 0x${ENCOUNTER_SEED_MIX.toString(16)};`,
    `export const ENCOUNTER_XORSHIFT: readonly [number, number, number] = ${JSON.stringify(ENCOUNTER_XORSHIFT)};`,
    `export const ASHFOX_VFX_BLEND_MODES: Readonly<Record<string, 'AdditiveBlending' | 'NormalBlending'>> = ${JSON.stringify(blendObj)};`,
    `export const SDK_DEFAULT_ATMO_TUNING: AshfoxAtmoTuningSpec = ${JSON.stringify(atmo, null, 2)};`,
    `export const SDK_DEFAULT_WATER_TUNING: AshfoxWaterTuningSpec = ${JSON.stringify(water, null, 2)};`,
    `export const SDK_DEFAULT_WATER_SETTINGS = ${JSON.stringify(DEFAULT_ASHFOX_SETTINGS.water, null, 2)};`,
    `export const SDK_DEFAULT_GRADE_SPEC = ${JSON.stringify(WORLD_GRADE_SHADER_SPEC, null, 2)};`,
  ].join('\n');
};
