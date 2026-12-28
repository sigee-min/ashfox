import { ART_DIRECTION_BOUNDS } from './artDirection.ts';

/** First four entries follow ashfoxWeatherMask channel order. */
export const WEATHERING_CLASSES = Object.freeze(['moss', 'grime', 'damp', 'dust', 'none'] as const);
type WeatheringClass = (typeof WEATHERING_CLASSES)[number];
export interface SurfaceFamily {
  readonly id: string;
  readonly f0: number | 'albedo';
  readonly clearcoat: number;
  readonly clearcoatRoughness: number;
  readonly microRoughnessAmp: number;
  readonly foliage: boolean;
  readonly weatheringClass: WeatheringClass;
  readonly response: readonly number[];
}
export const MAX_SURFACE_FAMILIES = 10;

export const surfaceFamilyKey = (f: SurfaceFamily) =>
  JSON.stringify([
    f.f0,
    f.microRoughnessAmp,
    f.clearcoat,
    f.clearcoatRoughness,
    f.foliage,
    f.weatheringClass,
    f.response,
  ]);
const unitOptic = (v: unknown) => typeof v === 'number' && v >= 0 && v <= 1;
export const isSurfaceFamily = (value: unknown): value is SurfaceFamily => {
  if (!value || typeof value !== 'object' || Object.keys(value).length !== 8) return false;
  const f = value as SurfaceFamily;
  return (
    typeof f.id === 'string' &&
    f.id.length > 0 &&
    f.id.trim() === f.id &&
    (f.f0 === 'albedo' || unitOptic(f.f0)) &&
    unitOptic(f.clearcoat) &&
    unitOptic(f.clearcoatRoughness) &&
    unitOptic(f.microRoughnessAmp) &&
    typeof f.foliage === 'boolean' &&
    WEATHERING_CLASSES.includes(f.weatheringClass) &&
    Array.isArray(f.response) &&
    f.response.length === 4 &&
    f.response.every((c) => typeof c === 'number' && c >= -1 && c <= 1)
  );
};
export const SURFACE_VARIATION_MASK = Object.freeze({ none: 0, rot4: 1, mirror: 2, offset: 4 });
export type SurfaceVariation = keyof typeof SURFACE_VARIATION_MASK;

/** Bit layout of packed per-layer surface flags in float32 mantissa (bits 0..13). */
export const SURFACE_FLAG_BITS = Object.freeze({
  dry: 8,
  snowFree: 16,
  triplanar: 32,
  porosityShift: 6,
  byteMask: 255,
} as const);

export const TERRAIN_ATLAS_VERSION = 2;
export const TERRAIN_ATLAS_CHANNEL_LAYOUT = 'rgba_base_ormh_normal_basin' as const;

export const SURFACE_TILE_SIZES = Object.freeze([16, 32, 64, 128, 256, 512] as const);
export type SurfaceTilePx = (typeof SURFACE_TILE_SIZES)[number];
export const MAX_SURFACE_TILE_PX = 512;
export const MAX_SURFACE_ATLAS_PX = 4096;
export const MAX_SURFACE_ATLAS_LONG_PX = 4608;
export const MAX_SURFACE_ATLAS_BYTES = MAX_SURFACE_ATLAS_PX * MAX_SURFACE_ATLAS_LONG_PX * 4;
export const MAX_PBR_MAP_PX = 1024;
export const MAX_PBR_MAP_BYTES = 16 * 1024 * 1024;
export const SURFACE_SOURCE_KINDS = Object.freeze(['procedural', 'pbr_maps'] as const);
export type SurfaceSourceKind = (typeof SURFACE_SOURCE_KINDS)[number];

export function isSurfaceTilePx(value: unknown): value is SurfaceTilePx {
  return typeof value === 'number' && (SURFACE_TILE_SIZES as readonly number[]).includes(value);
}

type SurfaceTuningSpec = Readonly<{
  macroMicroM: number;
  macroMicroWeight: number;
  hexLatticeFreq: number;
  macroNearM: number;
  macroFarM: number;
  macroAlbedoAmp: number;
  macroHueAmp: number;
  macroRoughnessAmp: number;
  bevelStrength: number;
  cavityShade: number;
  grimeSkyLimit: number;
  bevelWidthM: number;
  bevelHighlightGain: number;
  borderWidthM: number;
  mossHeightM: number;
  mossFalloff: number;
  grimeHeightM: number;
  grimeFalloff: number;
  dampHeightM: number;
  dampFalloff: number;
  dustHeightM: number;
  dustFalloff: number;
  detailScaleM: number;
}>;

/** Physical lengths in metres; amplitudes are signed-signal magnitudes. */
export const SURFACE_TUNING = Object.freeze({
  macroMicroM: 6,
  macroMicroWeight: 0.35,
  hexLatticeFreq: 0.85,
  macroNearM: 24,
  macroFarM: 96,
  macroAlbedoAmp: 0.07,
  macroHueAmp: 0.03,
  macroRoughnessAmp: 0.06,
  bevelStrength: 0.8,
  cavityShade: 0.2,
  grimeSkyLimit: 0.45,
  bevelWidthM: 0.035,
  bevelHighlightGain: 0.2,
  borderWidthM: 0.08,
  mossHeightM: 0.8,
  mossFalloff: 2,
  grimeHeightM: 1.2,
  grimeFalloff: 1.5,
  dampHeightM: 0.6,
  dampFalloff: 2,
  dustHeightM: 2,
  dustFalloff: 1,
  detailScaleM: 0.07,
} satisfies SurfaceTuningSpec);

/** Atlas UV rectangle (minU, minV, maxU, maxV) shared by all vertices of one face. */
export const POM_BOUNDS_ATTRIBUTE = '_POM_BOUNDS';
export const POM_BOUNDS_LAYOUT = Object.freeze({
  type: 'VEC4',
  componentType: 5123,
  normalized: true,
  byteStride: 8,
  components: 4,
  max: 65535,
} as const);

/**
 * The same rectangle where a face repeats its tile, as on the archetypes of a regional world: float,
 * in the units of `TEXCOORD_0`, and it may exceed 1.
 */
export const POM_BOUNDS_REPEAT_LAYOUT = Object.freeze({
  type: 'VEC4',
  componentType: 5126,
  normalized: false,
  byteStride: 16,
  components: 4,
} as const);

/** Relief is expressed in metres on a one-metre voxel face. */
export function validPomDepth(depth: unknown): depth is number {
  return typeof depth === 'number' && depth >= 0 && depth <= 0.05;
}

/** Material defaults used by the declaration and by direct SDK material construction. */
export const SURFACE_RESPONSE = Object.freeze({
  reliefSteps: 32,
  reliefFadeStartM: 16,
  reliefFadeEndM: 32,
  patchScaleM: 4.5,
  fillThreshold: 0.36,
  wetDarkening: 1,
  wetRoughnessFloor: ART_DIRECTION_BOUNDS.wetRoughnessFloor,
  wallCoating: 0.48,
});
export type SurfaceResponse = { readonly [K in keyof typeof SURFACE_RESPONSE]: number };

export interface SurfaceLayer extends Partial<SurfaceResponse> {
  readonly translucency?: number;
  readonly variation: SurfaceVariation;
  readonly family: SurfaceFamily;
  readonly borderLayer: number;
  readonly connectClass: number;
  readonly reliefDepthM?: number;
  readonly porosity?: number;
}
