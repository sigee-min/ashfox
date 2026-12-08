import { round2 } from '@ashfox/internal-contracts';
import type { WorldAtmospherePreset, WorldAtmosphereSpec } from '../../project/world/contract';
import { ATMOSPHERE_DEFAULTS } from '../../project/world/parseBlocks';
import type { WorldTimeStageSpec } from './contract';

type Rgb = readonly [number, number, number];
type TimeStage = WorldTimeStageSpec['stage'];

/** Per-preset look: the one table QA shading, manifest atmosphere and runtime time stages read. */
interface WorldLightPreset {
  readonly zenithRgb: Rgb;
  readonly horizonRgb: Rgb;
  readonly sunHaloRgb: Rgb;
  readonly sunKeyRgb: Rgb;
  readonly ambientShadowRgb: Rgb;
  readonly horizonGlowStrength: number;
  readonly fogWarmMix: number;
  /** Runtime ambient light for the anchor time stage. */
  readonly ambientRgb: Rgb;
  readonly alpenglow: number;
  readonly mieHalo: number;
  /** Diurnal stage the authored atmosphere describes; the other stages are offset from it. */
  readonly anchorStage: TimeStage;
}

const GOLDEN_KEY_RGB: Rgb = [1.0, 184 / 255, 108 / 255];

export const WORLD_LIGHT_PRESETS: Readonly<Record<WorldAtmospherePreset, WorldLightPreset>> = {
  golden_hour: {
    zenithRgb: [72, 92, 140],
    horizonRgb: [255, 194, 128],
    sunHaloRgb: [255, 214, 148],
    sunKeyRgb: [GOLDEN_KEY_RGB[0] * 1.08, GOLDEN_KEY_RGB[1] * 1.16, GOLDEN_KEY_RGB[2] * 1.06],
    ambientShadowRgb: [0.26, 0.35, 0.56],
    horizonGlowStrength: 0.5,
    fogWarmMix: 0.16,
    ambientRgb: [0.82, 0.72, 0.62],
    alpenglow: 0.85,
    mieHalo: 0.72,
    anchorStage: 'golden_hour',
  },
  clear_day: {
    zenithRgb: [72, 128, 202],
    horizonRgb: [207, 228, 247],
    sunHaloRgb: [255, 238, 194],
    sunKeyRgb: [1.04, 1.0, 0.9],
    ambientShadowRgb: [0.3, 0.42, 0.62],
    horizonGlowStrength: 0.1,
    fogWarmMix: 0,
    ambientRgb: [0.88, 0.91, 0.96],
    alpenglow: 0.25,
    mieHalo: 0.3,
    anchorStage: 'noon',
  },
  overcast: {
    zenithRgb: [122, 134, 148],
    horizonRgb: [185, 196, 207],
    sunHaloRgb: [214, 220, 226],
    sunKeyRgb: [0.72, 0.74, 0.78],
    ambientShadowRgb: [0.34, 0.38, 0.46],
    horizonGlowStrength: 0.08,
    fogWarmMix: 0,
    ambientRgb: [0.76, 0.79, 0.84],
    alpenglow: 0.25,
    mieHalo: 0.3,
    anchorStage: 'noon',
  },
  twilight: {
    zenithRgb: [28, 36, 78],
    horizonRgb: [148, 114, 158],
    sunHaloRgb: [240, 148, 118],
    sunKeyRgb: [0.92, 0.62, 0.52],
    ambientShadowRgb: [0.18, 0.25, 0.48],
    horizonGlowStrength: 0.34,
    fogWarmMix: 0.12,
    ambientRgb: [0.52, 0.48, 0.62],
    alpenglow: 0.85,
    mieHalo: 0.6,
    anchorStage: 'golden_hour',
  },
};

const byteHex = (v: number): string =>
  Math.max(0, Math.min(255, Math.round(v)))
    .toString(16)
    .padStart(2, '0');
const rgbHex = (rgb: Rgb): string => `#${byteHex(rgb[0])}${byteHex(rgb[1])}${byteHex(rgb[2])}`;
const wrapDeg = (deg: number): number => round2(((deg % 360) + 360) % 360);
const roundDensity = (v: number): number => Math.round(v * 1e6) / 1e6;

/** Stage look from a preset table entry and an atmosphere spec: the one stage builder. */
const presetStage = (stage: TimeStage, atmo: WorldAtmosphereSpec): WorldTimeStageSpec => {
  const look = WORLD_LIGHT_PRESETS[atmo.preset];
  return {
    stage,
    sunElevationDeg: atmo.sunElevationDeg,
    sunAzimuthDeg: wrapDeg(atmo.sunAzimuthDeg),
    skyColor: rgbHex(look.zenithRgb),
    horizonColor: rgbHex(look.horizonRgb),
    fogColor: atmo.fogColor,
    fogDensity: atmo.fogDensity,
    ambientRgb: look.ambientRgb,
  };
};

/**
 * Canonical diurnal cycle. Stages with a preset (noon = clear_day, golden_hour = golden_hour)
 * come from WORLD_LIGHT_PRESETS plus the preset's default atmosphere; only dawn and night,
 * which no preset describes, carry their own values.
 */
const CANONICAL_STAGES: readonly WorldTimeStageSpec[] = [
  {
    stage: 'dawn',
    sunElevationDeg: 10,
    sunAzimuthDeg: 95,
    skyColor: '#6f87b2',
    horizonColor: '#f2b88a',
    fogColor: '#dfb89c',
    fogDensity: 0.0024,
    ambientRgb: [0.68, 0.62, 0.72],
  },
  presetStage('noon', ATMOSPHERE_DEFAULTS.clear_day),
  presetStage('golden_hour', ATMOSPHERE_DEFAULTS.golden_hour),
  {
    stage: 'night',
    sunElevationDeg: -14,
    sunAzimuthDeg: 315,
    skyColor: '#12182b',
    horizonColor: '#243052',
    fogColor: '#1d2642',
    fogDensity: 0.0028,
    ambientRgb: [0.24, 0.3, 0.46],
  },
];

/**
 * Urban atmospheric perspective overrides: crisp daytime sky-haze and deep-indigo
 * city-glow night horizon so distant coarse LOD towers soften cleanly into aerial scatter.
 */
const URBAN_STAGE_OVERRIDES: Readonly<
  Partial<
    Record<
      TimeStage,
      Pick<
        WorldTimeStageSpec,
        'skyColor' | 'horizonColor' | 'fogColor' | 'fogDensity' | 'ambientRgb'
      >
    >
  >
> = {
  noon: {
    skyColor: '#4c84cc',
    horizonColor: '#c4daf0',
    fogColor: '#bed3e8',
    fogDensity: 0.0022,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  night: {
    skyColor: '#0e1428',
    horizonColor: '#262f59',
    fogColor: '#1d2547',
    fogDensity: 0.0034,
    ambientRgb: [0.26, 0.31, 0.5],
  },
};

/**
 * Derives the runtime time stages from the authored atmosphere: the preset's anchor stage
 * carries the authored sun, fog and preset look; the other canonical stages keep their
 * elevation and look, rotated by the authored sun azimuth and scaled by the authored fog
 * density relative to the canonical anchor stage.
 */
export const deriveTimeStages = (
  atmo: WorldAtmosphereSpec,
  urban = false,
): readonly WorldTimeStageSpec[] => {
  const anchorStage = WORLD_LIGHT_PRESETS[atmo.preset].anchorStage;
  const anchor = CANONICAL_STAGES.find((s) => s.stage === anchorStage)!;
  const azDelta = atmo.sunAzimuthDeg - anchor.sunAzimuthDeg;
  const fogScale = atmo.fogDensity / anchor.fogDensity;
  return CANONICAL_STAGES.map((s) => {
    const base =
      s.stage === anchorStage
        ? presetStage(s.stage, atmo)
        : {
            ...s,
            sunAzimuthDeg: wrapDeg(s.sunAzimuthDeg + azDelta),
            fogDensity: roundDensity(s.fogDensity * fogScale),
          };
    const urbanLook = urban ? URBAN_STAGE_OVERRIDES[s.stage] : undefined;
    if (!urbanLook) return base;
    return {
      ...base,
      skyColor: urbanLook.skyColor,
      horizonColor: urbanLook.horizonColor,
      fogColor: urbanLook.fogColor,
      fogDensity: Math.max(base.fogDensity, urbanLook.fogDensity),
      ambientRgb: urbanLook.ambientRgb,
    };
  });
};
