import type { WaterBodyKind, WaterFoamStyle, WaterPresetId } from './water.ts';

/** Closed resolved water-body look record emitted once per body into manifest `water[]`. */
export interface ResolvedWater {
  readonly id: string;
  readonly emission: readonly [number, number, number];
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
  readonly foamColor: readonly [number, number, number];
}
