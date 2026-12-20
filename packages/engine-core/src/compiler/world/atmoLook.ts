import { round2 } from '@ashfox/internal-contracts';
import type { ResolvedLook } from '../../../../../packages/library/sdk/spec/look';
import { WORLD_TIME_STAGES } from '../../../../../packages/library/sdk/spec/timeStages';
import type { WorldTimeStageSpec } from './contract';

type Rgb = readonly [number, number, number];
type TimeStage = WorldTimeStageSpec['stage'];

const byteHex = (v: number): string =>
  Math.max(0, Math.min(255, Math.round(v)))
    .toString(16)
    .padStart(2, '0');
const rgbHex = (rgb: Rgb): string => `#${byteHex(rgb[0])}${byteHex(rgb[1])}${byteHex(rgb[2])}`;
const wrapDeg = (deg: number): number => round2(((deg % 360) + 360) % 360);
const roundDensity = (v: number): number => Math.round(v * 1e6) / 1e6;

/**
 * Canonical diurnal cycle: each stage's own sun, sky, fog and ambient. A world's look replaces
 * its anchor stage; the other stages are offset from these by the authored sun and fog.
 */
const CANONICAL_STAGES: Readonly<Record<TimeStage, Omit<WorldTimeStageSpec, 'stage'>>> = {
  dawn: {
    sunElevationDeg: 10,
    sunAzimuthDeg: 95,
    skyColor: '#6f87b2',
    horizonColor: '#f2b88a',
    fogColor: '#dfb89c',
    fogDensity: 0.0024,
    ambientRgb: [0.68, 0.62, 0.72],
  },
  noon: {
    sunElevationDeg: 52,
    sunAzimuthDeg: 210,
    skyColor: '#4880ca',
    horizonColor: '#cfe4f7',
    fogColor: '#cfe4f7',
    fogDensity: 0.0012,
    ambientRgb: [0.88, 0.91, 0.96],
  },
  golden_hour: {
    sunElevationDeg: 22,
    sunAzimuthDeg: 235,
    skyColor: '#485c8c',
    horizonColor: '#ffc280',
    fogColor: '#e8c49e',
    fogDensity: 0.0022,
    ambientRgb: [0.82, 0.72, 0.62],
  },
  night: {
    sunElevationDeg: -16,
    sunAzimuthDeg: 315,
    skyColor: '#060a16',
    horizonColor: '#121b33',
    fogColor: '#0c1324',
    fogDensity: 0.0028,
    ambientRgb: [0.09, 0.13, 0.23],
  },
};

/** The anchor stage a look describes: its sun, sky, fog and ambient. */
const lookStage = (stage: TimeStage, look: ResolvedLook): WorldTimeStageSpec => ({
  stage,
  sunElevationDeg: look.sun.elevationDeg,
  sunAzimuthDeg: wrapDeg(look.sun.azimuthDeg),
  skyColor: rgbHex(look.sky.zenithRgb),
  horizonColor: rgbHex(look.sky.horizonRgb),
  fogColor: look.fog.color,
  fogDensity: look.fog.density,
  ambientRgb: look.bounce.ambientRgb,
});

/**
 * Urban non-anchor atmospheric perspective defaults: crisp daytime sky-haze and deep-indigo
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
    skyColor: '#050914',
    horizonColor: '#111a33',
    fogColor: '#0c1326',
    fogDensity: 0.0034,
    ambientRgb: [0.09, 0.13, 0.24],
  },
};

/**
 * Derives the runtime time stages from the resolved look: the look's anchor stage carries the
 * look's sun, fog and sky; the other canonical stages keep their elevation and look, rotated by
 * the look's sun azimuth and scaled by its fog density relative to the canonical anchor stage.
 */
export const deriveTimeStages = (
  look: ResolvedLook,
  urban = false,
): readonly WorldTimeStageSpec[] => {
  const anchor = CANONICAL_STAGES[look.anchorStage];
  const azDelta = look.sun.azimuthDeg - anchor.sunAzimuthDeg;
  const fogScale = look.fog.density / anchor.fogDensity;
  return WORLD_TIME_STAGES.map((stage) => {
    if (stage === look.anchorStage) return lookStage(stage, look);
    const s = CANONICAL_STAGES[stage];
    const base = {
      stage,
      ...s,
      sunAzimuthDeg: wrapDeg(s.sunAzimuthDeg + azDelta),
      fogDensity: roundDensity(s.fogDensity * fogScale),
    };
    const urbanLook = urban ? URBAN_STAGE_OVERRIDES[stage] : undefined;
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
