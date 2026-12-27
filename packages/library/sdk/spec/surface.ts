import { ART_DIRECTION_BOUNDS } from './artDirection.ts';

/** Tier-invariant world surface optics; model authoring palettes remain separate. */
const mossWeathering = 'moss';
/** First four entries follow ashfoxWeatherMask channel order. */
export const WEATHERING_CLASSES = Object.freeze([
  mossWeathering,
  'grime',
  'damp',
  'dust',
  'none',
] as const);
type WeatheringClass = (typeof WEATHERING_CLASSES)[number];
export type SurfaceClassSpec<F0 extends number | 'albedo'> = Readonly<{
  /** Linear dielectric F0, or the albedo itself for a conductor. */
  f0: F0;
  clearcoat: number;
  clearcoatRoughness: number;
  microRoughnessAmp: number;
  /** Default wetting darkening porosity in [0, 1]. */
  porosity: number;
  weatheringClass: WeatheringClass;
}>;

type DielectricClass =
  'stone' | 'brick' | 'cobble' | 'plaster' | 'wood' | 'glass' | 'ceramic_tile' | 'soil' | 'foliage';
type SurfaceClassesSpec = Readonly<Record<DielectricClass, SurfaceClassSpec<number>>> &
  Readonly<{ metal: SurfaceClassSpec<'albedo'> }>;

const surfaceClass = <F0 extends number | 'albedo'>(
  f0: F0,
  clearcoat: number,
  clearcoatRoughness: number,
  microRoughnessAmp: number,
  porosity: number,
  weatheringClass: WeatheringClass,
): SurfaceClassSpec<F0> =>
  Object.freeze({
    f0,
    clearcoat,
    clearcoatRoughness,
    microRoughnessAmp,
    porosity,
    weatheringClass,
  });

export const SURFACE_CLASSES = Object.freeze({
  stone: surfaceClass(0.04, ART_DIRECTION_BOUNDS.dryCoatMax, 0.8, 0.1, 0.45, mossWeathering),
  brick: surfaceClass(0.04, ART_DIRECTION_BOUNDS.dryCoatMax, 0.8, 0.1, 0.65, 'grime'),
  cobble: surfaceClass(0.04, ART_DIRECTION_BOUNDS.dryCoatMax, 0.7, 0.12, 0.42, mossWeathering),
  plaster: surfaceClass(0.03, ART_DIRECTION_BOUNDS.dryCoatMax, 0.9, 0.06, 0.6, 'damp'),
  wood: surfaceClass(0.04, ART_DIRECTION_BOUNDS.dryCoatMax, 0.6, 0.08, 0.58, 'damp'),
  metal: surfaceClass('albedo', 0.2, 0.3, 0.04, 0.05, 'grime'),
  glass: surfaceClass(0.04, 0.6, 0.08, 0, 0.0, 'none'),
  ceramic_tile: surfaceClass(0.05, ART_DIRECTION_BOUNDS.dryCoatMax, 0.25, 0.03, 0.08, 'dust'),
  soil: surfaceClass(0.02, ART_DIRECTION_BOUNDS.dryCoatMax, 1, 0.12, 0.82, 'damp'),
  foliage: surfaceClass(0.04, ART_DIRECTION_BOUNDS.dryCoatMax, 0.5, 0.04, 0.35, 'none'),
} satisfies SurfaceClassesSpec);

export type SurfaceClassId = keyof typeof SURFACE_CLASSES;

/** Canonical ordered surface class identifiers, indices, optics `(f0|-1, microRoughnessAmp, clearcoat, clearcoatRoughness)`, and variation bitmasks. */
export const SURFACE_CLASS_IDS = Object.freeze(Object.keys(SURFACE_CLASSES) as SurfaceClassId[]);
export const SURFACE_CLASS_INDEX = Object.freeze(
  Object.fromEntries(SURFACE_CLASS_IDS.map((id, i) => [id, i])) as Record<SurfaceClassId, number>,
);
export const SURFACE_CLASS_OPTICS = Object.freeze(
  SURFACE_CLASS_IDS.map((id) => {
    const spec = SURFACE_CLASSES[id];
    return Object.freeze([
      spec.f0 === 'albedo' ? -1 : spec.f0,
      spec.microRoughnessAmp,
      spec.clearcoat,
      spec.clearcoatRoughness,
    ] as const);
  }),
);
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
  weatherResponse: Readonly<Record<WeatheringClass, readonly [number, number, number, number]>>;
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
  // Relative RGB and additive roughness at full coverage.
  weatherResponse: Object.freeze({
    [mossWeathering]: [-0.33, 0.12, -0.4, 0.13],
    grime: [-0.32, -0.34, -0.35, 0.1],
    damp: [-0.27, -0.24, -0.2, -0.22],
    dust: [0.24, 0.18, 0.09, 0.12],
    none: [0, 0, 0, 0],
  } as const),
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
  readonly surfaceClass: SurfaceClassId;
  readonly borderLayer: number;
  readonly connectClass: number;
  readonly weatheringClass: WeatheringClass;
  readonly reliefDepthM?: number;
  readonly porosity?: number;
}
