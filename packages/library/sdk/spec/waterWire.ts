import {
  WATER_BODY_KINDS,
  WATER_FOAM_STYLES,
  type WaterBodyKind,
  type WaterFoamStyle,
  type WaterPresetId,
} from './water.ts';
import { wireRequired, type WireTable } from './wire.ts';
import { checkWireRecord, failWorldWire } from './worldWire.ts';

/** Closed key set of one `water[]` entry (`ResolvedWater`). */
export const WORLD_WATER_WIRE = {
  id: wireRequired('text'),
  kind: wireRequired('enum', WATER_BODY_KINDS),
  preset: wireRequired('text'),
  extinctionPerMeter: wireRequired('vec3'),
  shoreExtinctionPerMeter: wireRequired('vec3'),
  scatterAlbedo: wireRequired('vec3'),
  minSurfaceAlpha: wireRequired('nonneg'),
  ggxRoughness: wireRequired('nonneg'),
  toksvigDistMeters: wireRequired('positive'),
  toksvigRoughnessGain: wireRequired('nonneg'),
  refractionStrength: wireRequired('nonneg'),
  causticStrength: wireRequired('nonneg'),
  foamStyle: wireRequired('enum', WATER_FOAM_STYLES),
  foamStrength: wireRequired('nonneg'),
  foamBandWidthM: wireRequired('nonneg'),
  foamPersistenceS: wireRequired('nonneg'),
  waveLengthM: wireRequired('positive'),
  waveAmplitudeM: wireRequired('nonneg'),
  waveSteepness: wireRequired('nonneg'),
  rippleSlope: wireRequired('nonneg'),
  flowSpeedMps: wireRequired('nonneg'),
  clarity: wireRequired('nonneg'),
  godRayStrength: wireRequired('nonneg'),
  underwaterClarity: wireRequired('nonneg'),
  foamColor: wireRequired('vec3'),
} as const satisfies WireTable;

/** Closed resolved water-body look record emitted once per body into manifest `water[]`. */
export interface ResolvedWater {
  readonly id: string;
  readonly kind: WaterBodyKind;
  readonly preset: WaterPresetId;
  readonly extinctionPerMeter: readonly [number, number, number];
  readonly shoreExtinctionPerMeter: readonly [number, number, number];
  readonly scatterAlbedo: readonly [number, number, number];
  readonly minSurfaceAlpha: number;
  readonly ggxRoughness: number;
  readonly toksvigDistMeters: number;
  readonly toksvigRoughnessGain: number;
  readonly refractionStrength: number;
  readonly causticStrength: number;
  readonly foamStyle: WaterFoamStyle;
  readonly foamStrength: number;
  readonly foamBandWidthM: number;
  readonly foamPersistenceS: number;
  readonly waveLengthM: number;
  readonly waveAmplitudeM: number;
  readonly waveSteepness: number;
  readonly rippleSlope: number;
  readonly flowSpeedMps: number;
  readonly clarity: number;
  readonly godRayStrength: number;
  readonly underwaterClarity: number;
  readonly foamColor: readonly [number, number, number];
}

export const checkWorldWater = (water: unknown): void => {
  if (water === undefined) return;
  if (!Array.isArray(water)) failWorldWire('water must be a list');
  const seen = new Set<string>();
  (water as readonly unknown[]).forEach((entry, i) => {
    const rec = checkWireRecord(entry, WORLD_WATER_WIRE, `water[${i}]`, true);
    const id = String(rec.id);
    if (seen.has(id)) failWorldWire(`water[${i}] duplicates id "${id}"`);
    seen.add(id);
    if (Number(rec.clarity) > 1) failWorldWire(`water[${i}].clarity must be in [0, 1]`);
    if (Number(rec.underwaterClarity) > 1) {
      failWorldWire(`water[${i}].underwaterClarity must be in [0, 1]`);
    }
  });
};
