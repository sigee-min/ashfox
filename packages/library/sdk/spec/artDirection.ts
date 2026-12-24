/**
 * Portable linear Color Script and physical look contract (Layer 1 spec SSOT).
 *
 * Sole authority for the muted palette, stable material IDs, ordered linear
 * luminance bands, 70/20/10 area masks, mip semantics, stage lighting,
 * continuous 40 m clear-air atmosphere, contact visibility and moisture
 * response shared by TypeScript and Rust SDKs.
 */
import { WORLD_TIME_STAGES, type WorldTimeStage } from './timeStages.ts';
import { isWireRecord, wireRecordError, wireRequired, type WireTable } from './wire.ts';

export type ArtDirectionRgb = readonly [number, number, number];
export type ArtDirectionBandId = 'roofs' | 'terrain' | 'roads' | 'walls';
export type ArtDirectionAreaClass = 'primary' | 'secondary' | 'accent';
export type ArtDirectionSurfaceState = 'dry' | 'wet' | 'water' | 'metal' | 'glass';
export type ArtDirectionMediaKind = 'authored' | 'clear';

export const ART_DIRECTION_SCHEMA_VERSION = 1 as const;
export const ART_DIRECTION_BAND_ORDER = Object.freeze([
  'roofs',
  'terrain',
  'roads',
  'walls',
] as const satisfies readonly ArtDirectionBandId[]);
export const ART_DIRECTION_GLOSS_ROLES = Object.freeze([
  'wet',
  'water',
  'metal',
  'glass',
] as const satisfies readonly ArtDirectionSurfaceState[]);
export const ART_DIRECTION_SURFACE_STATES = Object.freeze([
  'dry',
  ...ART_DIRECTION_GLOSS_ROLES,
] as const satisfies readonly ArtDirectionSurfaceState[]);
export const ART_DIRECTION_AREA_CLASSES = Object.freeze([
  'primary',
  'secondary',
  'accent',
] as const satisfies readonly ArtDirectionAreaClass[]);
export const ART_DIRECTION_MEDIA_KINDS = Object.freeze([
  'authored',
  'clear',
] as const satisfies readonly ArtDirectionMediaKind[]);

export const ART_DIRECTION_COLOR_SPACE = Object.freeze({
  primaries: 'rec709_linear_rgb',
  transfer: 'iec_61966_2_1_srgb_once',
  lumaWeights: Object.freeze([0.2126, 0.7152, 0.0722] as const),
} as const);

export const ART_DIRECTION_UNITS = Object.freeze({
  rgb: 'linear_rec709_0_1',
  radiance: 'linear_rec709_radiance',
  emission: 'cd_per_m2',
  roughness: 'perceptual_roughness_0_1',
  metallic: 'metallic_0_1',
  coat: 'clearcoat_0_1',
  alpha: 'coverage_0_1',
  ior: 'refractive_index',
  transmission: 'transmission_0_1',
  luminance: 'relative_linear_luminance_0_1',
  areaRatio: 'fraction_0_1',
  tolerance: 'relative_fraction_0_1',
  exposureEv100: 'ev100',
  sunLux: 'lux',
  angleDeg: 'degrees',
  distanceM: 'metres',
  heightM: 'metres',
  rangeM: 'metres',
  clearAirM: 'metres',
  extinctionPerM: 'per_metre',
  scatterAlbedo: 'fraction_0_1',
  phaseG: 'hg_asymmetry_unitless',
  contactVisibility: 'fraction_0_1',
  moisture: 'fraction_0_1',
  shelter: 'fraction_0_1',
} as const);

export const ART_DIRECTION_PRECEDENCE = Object.freeze([
  'manifest.artDirection',
  'material.authoredOpticalOverrides',
  'artDirection.materialClass',
  'artDirection.palette',
] as const);

export const ART_DIRECTION_COMBINATION_ORDER = Object.freeze([
  'dry_base_material',
  'shelter_attenuated_moisture',
  'contact_visibility',
  'direct_and_sky_lighting',
  'atmosphere_extinction_inscatter',
  'emission_linear_hdr',
  'exposure_ev100',
] as const);

export const ART_DIRECTION_WIRE_NAMES = Object.freeze({
  schemaVersion: 'schemaVersion',
  colorSpace: 'colorSpace',
  units: 'units',
  precedence: 'precedence',
  combinationOrder: 'combinationOrder',
  luminanceTolerance: 'luminanceTolerance',
  luminanceBands: 'luminanceBands',
  areaMasks: 'areaMasks',
  mipSemantics: 'mipSemantics',
  palette: 'palette',
  stages: 'stages',
  atmosphere: 'atmosphere',
  contact: 'contact',
  moisture: 'moisture',
} as const);

export const ART_DIRECTION_BOUNDS = Object.freeze({
  nonmetalAlbedoMin: 0.04,
  nonmetalAlbedoMax: 0.65,
  dryRoughnessMin: 0.78,
  dryRoughnessMax: 0.95,
  dryCoatMax: 0,
  wetRoughnessMin: 0.04,
  wetRoughnessFloor: 0.04,
  metalRoughnessMin: 0.04,
  glassRoughnessMax: 0.25,
  waterRoughnessMax: 0.3,
  phaseGAbsMax: 0.99,
  luminanceToleranceMin: 0.08,
  luminanceToleranceMax: 0.12,
  defaultLuminanceTolerance: 0.1,
  clearAirMinM: 40,
  exposureEv100Min: -8,
  exposureEv100Max: 18,
} as const);

export interface ArtDirectionBand {
  readonly min: number;
  readonly max: number;
}

export interface ArtDirectionMaterialSpec {
  readonly id: string;
  readonly index: number;
  readonly band: ArtDirectionBandId | null;
  readonly areaClass: ArtDirectionAreaClass;
  readonly surfaceState: ArtDirectionSurfaceState;
  readonly albedoLinear: ArtDirectionRgb;
  readonly roughness: number;
  readonly metallic: number;
  readonly coat: number;
  readonly alpha: number;
  readonly emissionLinear: ArtDirectionRgb;
  readonly ior: number;
  readonly transmission: number;
}

export interface ArtDirectionAreaMasks {
  readonly primary: number;
  readonly secondary: number;
  readonly accent: number;
  readonly tileSpan: 10;
}

export interface ArtDirectionMipSemantics {
  readonly baseColor: 'linear_box_decode_once';
  readonly normal: 'unit_vector_renormalize_toksvig';
  readonly roughness: 'toksvig_variance_convolved_perceptual';
  readonly metallic: 'linear_box';
  readonly emissive: 'linear_hdr_box';
  readonly alpha: 'coverage_preserving_mips';
  readonly maxLevelRule: 'floor_log2_max_dim';
  readonly requiresCompleteChain: true;
}

export interface ArtDirectionStageSpec {
  readonly skyZenithRadiance: ArtDirectionRgb;
  readonly skyHorizonRadiance: ArtDirectionRgb;
  readonly skyIrradiance: ArtDirectionRgb;
  readonly groundIrradiance: ArtDirectionRgb;
  readonly directSpectralRatio: ArtDirectionRgb;
  readonly skySpectralRatio: ArtDirectionRgb;
  readonly exposureEv100: number;
  readonly sunLux: number;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
}

export interface ArtDirectionAtmosphereLayer {
  readonly id: string;
  readonly baseHeightM: number;
  readonly topHeightM: number;
  readonly rangeM: number;
  readonly extinctionPerM: number;
  readonly scatterAlbedo: number;
  readonly phaseG: number;
}

export interface ArtDirectionAtmosphere {
  readonly clearAirM: number;
  readonly mediaKind: ArtDirectionMediaKind;
  readonly layers: readonly ArtDirectionAtmosphereLayer[];
}

export interface ArtDirectionAtmosphereSample {
  readonly opticalDepth: number;
  readonly transmittance: number;
  readonly inScatterWeight: number;
}

export interface ArtDirectionContact {
  readonly minVisibility: number;
  readonly maxDistanceM: number;
  readonly minScaleM: number;
  readonly referenceScaleM: number;
}

export interface ArtDirectionMoisture {
  readonly albedoDarkening: number;
  readonly roughnessDrop: number;
  readonly wetRoughnessFloor: number;
  readonly wetCoatMax: number;
  readonly shelterDryCutoff: number;
}

export interface ArtDirectionSurfaceSample {
  readonly effectiveWetness: number;
  readonly albedoLinear: ArtDirectionRgb;
  readonly roughness: number;
  readonly coat: number;
}

export interface ArtDirectionContract {
  readonly schemaVersion: typeof ART_DIRECTION_SCHEMA_VERSION;
  readonly colorSpace: typeof ART_DIRECTION_COLOR_SPACE;
  readonly units: typeof ART_DIRECTION_UNITS;
  readonly precedence: typeof ART_DIRECTION_PRECEDENCE;
  readonly combinationOrder: typeof ART_DIRECTION_COMBINATION_ORDER;
  readonly luminanceTolerance: number;
  readonly luminanceBands: Readonly<Record<ArtDirectionBandId, ArtDirectionBand>>;
  readonly areaMasks: ArtDirectionAreaMasks;
  readonly mipSemantics: ArtDirectionMipSemantics;
  readonly palette: readonly ArtDirectionMaterialSpec[];
  readonly stages: Readonly<Record<WorldTimeStage, ArtDirectionStageSpec>>;
  readonly atmosphere: ArtDirectionAtmosphere;
  readonly contact: ArtDirectionContact;
  readonly moisture: ArtDirectionMoisture;
}

const ZERO_RGB: ArtDirectionRgb = Object.freeze([0, 0, 0] as const);

const mkMat = (
  id: string,
  index: number,
  band: ArtDirectionBandId | null,
  areaClass: ArtDirectionAreaClass,
  surfaceState: ArtDirectionSurfaceState,
  albedoLinear: ArtDirectionRgb,
  roughness: number,
  opts?: Partial<
    Pick<
      ArtDirectionMaterialSpec,
      'metallic' | 'coat' | 'alpha' | 'emissionLinear' | 'ior' | 'transmission'
    >
  >,
): ArtDirectionMaterialSpec =>
  Object.freeze({
    id,
    index,
    band,
    areaClass,
    surfaceState,
    albedoLinear: Object.freeze([...albedoLinear] as const),
    roughness,
    metallic: opts?.metallic ?? 0,
    coat: opts?.coat ?? 0,
    alpha: opts?.alpha ?? 1,
    emissionLinear: Object.freeze([...(opts?.emissionLinear ?? ZERO_RGB)] as const),
    ior: opts?.ior ?? 1.5,
    transmission: opts?.transmission ?? 0,
  });

export const ART_DIRECTION_PALETTE: readonly ArtDirectionMaterialSpec[] = Object.freeze([
  mkMat('roof_slate', 0, 'roofs', 'secondary', 'dry', [0.09, 0.1, 0.12], 0.88),
  mkMat('roof_terracotta', 1, 'roofs', 'secondary', 'dry', [0.18, 0.1, 0.08], 0.86),
  mkMat('roof_thatch', 2, 'roofs', 'secondary', 'dry', [0.15, 0.13, 0.08], 0.93),
  mkMat('terrain_meadow', 3, 'terrain', 'primary', 'dry', [0.14, 0.2, 0.11], 0.92),
  mkMat('terrain_soil', 4, 'terrain', 'primary', 'dry', [0.18, 0.15, 0.1], 0.94),
  mkMat('terrain_rock', 5, 'terrain', 'primary', 'dry', [0.21, 0.22, 0.23], 0.87),
  mkMat('foliage_canopy', 6, 'terrain', 'primary', 'dry', [0.12, 0.19, 0.1], 0.9),
  mkMat('wood_bark', 7, 'terrain', 'primary', 'dry', [0.17, 0.14, 0.11], 0.91),
  mkMat('road_cobble', 8, 'roads', 'secondary', 'dry', [0.3, 0.3, 0.29], 0.82),
  mkMat('road_dirt', 9, 'roads', 'secondary', 'dry', [0.34, 0.29, 0.22], 0.9),
  mkMat('road_asphalt', 10, 'roads', 'secondary', 'dry', [0.27, 0.28, 0.3], 0.84),
  mkMat('wall_stone', 11, 'walls', 'accent', 'dry', [0.42, 0.42, 0.4], 0.85),
  mkMat('wall_plaster', 12, 'walls', 'accent', 'dry', [0.55, 0.52, 0.46], 0.89),
  mkMat('wall_brick', 13, 'walls', 'accent', 'dry', [0.48, 0.38, 0.33], 0.86),
  mkMat('wall_timber', 14, 'walls', 'secondary', 'dry', [0.43, 0.39, 0.33], 0.83),
  mkMat('metal_iron', 15, null, 'accent', 'metal', [0.56, 0.57, 0.58], 0.32, { metallic: 1 }),
  mkMat('glass_clear', 16, null, 'accent', 'glass', [0.85, 0.9, 0.92], 0.06, {
    coat: 0.6,
    alpha: 0.35,
    ior: 1.5,
    transmission: 0.9,
  }),
  mkMat('water_surface', 17, null, 'primary', 'water', [0.06, 0.14, 0.18], 0.05, {
    coat: 0.8,
    alpha: 0.82,
    ior: 1.333,
    transmission: 0.85,
  }),
  mkMat('wet_stone', 18, null, 'secondary', 'wet', [0.22, 0.22, 0.21], 0.28, { coat: 0.65 }),
  mkMat('terrain_snow', 19, 'terrain', 'primary', 'dry', [0.24, 0.25, 0.27], 0.78),
]);

export const ART_DIRECTION_MATERIAL_IDS = Object.freeze(
  ART_DIRECTION_PALETTE.map((entry) => entry.id),
);

export const ART_DIRECTION_LUMINANCE_BANDS: Readonly<Record<ArtDirectionBandId, ArtDirectionBand>> =
  Object.freeze({
    roofs: Object.freeze({ min: 0.06, max: 0.14 }),
    terrain: Object.freeze({ min: 0.14, max: 0.26 }),
    roads: Object.freeze({ min: 0.26, max: 0.38 }),
    walls: Object.freeze({ min: 0.38, max: 0.56 }),
  });

export const ART_DIRECTION_AREA_MASKS: ArtDirectionAreaMasks = Object.freeze({
  primary: 0.7,
  secondary: 0.2,
  accent: 0.1,
  tileSpan: 10,
});

export const ART_DIRECTION_MIP_SEMANTICS: ArtDirectionMipSemantics = Object.freeze({
  baseColor: 'linear_box_decode_once',
  normal: 'unit_vector_renormalize_toksvig',
  roughness: 'toksvig_variance_convolved_perceptual',
  metallic: 'linear_box',
  emissive: 'linear_hdr_box',
  alpha: 'coverage_preserving_mips',
  maxLevelRule: 'floor_log2_max_dim',
  requiresCompleteChain: true,
});

const round12 = (value: number): number => Math.round(value * 1e12) / 1e12;

const normalizeRatio = (rgb: ArtDirectionRgb): ArtDirectionRgb => {
  const maxC = Math.max(rgb[0], rgb[1], rgb[2]);
  return maxC === 0
    ? ZERO_RGB
    : Object.freeze([
        round12(rgb[0] / maxC),
        round12(rgb[1] / maxC),
        round12(rgb[2] / maxC),
      ] as const);
};

export const ART_DIRECTION_STAGES: Readonly<Record<WorldTimeStage, ArtDirectionStageSpec>> =
  Object.freeze({
    dawn: Object.freeze({
      skyZenithRadiance: Object.freeze([0.16, 0.22, 0.38] as const),
      skyHorizonRadiance: Object.freeze([0.62, 0.44, 0.34] as const),
      skyIrradiance: Object.freeze([0.24, 0.28, 0.42] as const),
      groundIrradiance: Object.freeze([0.22, 0.17, 0.12] as const),
      directSpectralRatio: Object.freeze([1, 0.72, 0.46] as const),
      skySpectralRatio: normalizeRatio([0.24, 0.28, 0.42]),
      exposureEv100: 8.2,
      sunLux: 1800,
      sunElevationDeg: 8,
      sunAzimuthDeg: 95,
    }),
    noon: Object.freeze({
      skyZenithRadiance: Object.freeze([0.2, 0.38, 0.72] as const),
      skyHorizonRadiance: Object.freeze([0.62, 0.7, 0.78] as const),
      skyIrradiance: Object.freeze([0.36, 0.42, 0.52] as const),
      groundIrradiance: Object.freeze([0.32, 0.27, 0.21] as const),
      directSpectralRatio: Object.freeze([1, 0.96, 0.9] as const),
      skySpectralRatio: normalizeRatio([0.36, 0.42, 0.52]),
      exposureEv100: 9.7,
      sunLux: 10000,
      sunElevationDeg: 52,
      sunAzimuthDeg: 210,
    }),
    golden_hour: Object.freeze({
      skyZenithRadiance: Object.freeze([0.18, 0.26, 0.48] as const),
      skyHorizonRadiance: Object.freeze([0.78, 0.52, 0.3] as const),
      skyIrradiance: Object.freeze([0.26, 0.34, 0.52] as const),
      groundIrradiance: Object.freeze([0.34, 0.24, 0.15] as const),
      directSpectralRatio: Object.freeze([1, 0.64, 0.34] as const),
      skySpectralRatio: normalizeRatio([0.26, 0.34, 0.52]),
      exposureEv100: 8.8,
      sunLux: 4200,
      sunElevationDeg: 18,
      sunAzimuthDeg: 245,
    }),
    night: Object.freeze({
      skyZenithRadiance: Object.freeze([0.015, 0.024, 0.052] as const),
      skyHorizonRadiance: Object.freeze([0.032, 0.048, 0.088] as const),
      skyIrradiance: Object.freeze([0.04, 0.06, 0.11] as const),
      groundIrradiance: Object.freeze([0.028, 0.024, 0.02] as const),
      directSpectralRatio: Object.freeze([0.76, 0.84, 1] as const),
      skySpectralRatio: normalizeRatio([0.04, 0.06, 0.11]),
      exposureEv100: 4.0,
      sunLux: 120,
      sunElevationDeg: 24,
      sunAzimuthDeg: 315,
    }),
  });

export const ART_DIRECTION_ATMOSPHERE: ArtDirectionAtmosphere = Object.freeze({
  clearAirM: 40,
  mediaKind: 'authored',
  layers: Object.freeze([
    Object.freeze({
      id: 'valley_haze',
      baseHeightM: 0,
      topHeightM: 80,
      rangeM: 600,
      extinctionPerM: 0.0018,
      scatterAlbedo: 0.85,
      phaseG: 0.62,
    }),
    Object.freeze({
      id: 'boundary_air',
      baseHeightM: 60,
      topHeightM: 400,
      rangeM: 1800,
      extinctionPerM: 0.0007,
      scatterAlbedo: 0.9,
      phaseG: 0.25,
    }),
  ]),
});

export const ART_DIRECTION_CONTACT: ArtDirectionContact = Object.freeze({
  minVisibility: 0.35,
  maxDistanceM: 80,
  minScaleM: 0.1,
  referenceScaleM: 1,
});

export const ART_DIRECTION_MOISTURE: ArtDirectionMoisture = Object.freeze({
  albedoDarkening: 0.42,
  roughnessDrop: 0.65,
  wetRoughnessFloor: ART_DIRECTION_BOUNDS.wetRoughnessFloor,
  wetCoatMax: 0.7,
  shelterDryCutoff: 0.02,
});

export const DEFAULT_ART_DIRECTION_CONTRACT: ArtDirectionContract = Object.freeze({
  schemaVersion: ART_DIRECTION_SCHEMA_VERSION,
  colorSpace: ART_DIRECTION_COLOR_SPACE,
  units: ART_DIRECTION_UNITS,
  precedence: ART_DIRECTION_PRECEDENCE,
  combinationOrder: ART_DIRECTION_COMBINATION_ORDER,
  luminanceTolerance: ART_DIRECTION_BOUNDS.defaultLuminanceTolerance,
  luminanceBands: ART_DIRECTION_LUMINANCE_BANDS,
  areaMasks: ART_DIRECTION_AREA_MASKS,
  mipSemantics: ART_DIRECTION_MIP_SEMANTICS,
  palette: ART_DIRECTION_PALETTE,
  stages: ART_DIRECTION_STAGES,
  atmosphere: ART_DIRECTION_ATMOSPHERE,
  contact: ART_DIRECTION_CONTACT,
  moisture: ART_DIRECTION_MOISTURE,
});

const CONTRACT_WIRE = {
  schemaVersion: wireRequired('const', ART_DIRECTION_SCHEMA_VERSION),
  colorSpace: wireRequired('record'),
  units: wireRequired('record'),
  precedence: wireRequired('texts'),
  combinationOrder: wireRequired('texts'),
  luminanceTolerance: wireRequired('positive'),
  luminanceBands: wireRequired('record'),
  areaMasks: wireRequired('record'),
  mipSemantics: wireRequired('record'),
  palette: wireRequired('list'),
  stages: wireRequired('record'),
  atmosphere: wireRequired('record'),
  contact: wireRequired('record'),
  moisture: wireRequired('record'),
} as const satisfies WireTable;

const BAND_WIRE = { min: wireRequired('nonneg'), max: wireRequired('positive') } as const;
const MATERIAL_WIRE = {
  id: wireRequired('text'),
  index: wireRequired('index'),
  band: wireRequired('enum', [...ART_DIRECTION_BAND_ORDER]),
  areaClass: wireRequired('enum', [...ART_DIRECTION_AREA_CLASSES]),
  surfaceState: wireRequired('enum', [...ART_DIRECTION_SURFACE_STATES]),
  albedoLinear: wireRequired('vec3'),
  roughness: wireRequired('nonneg'),
  metallic: wireRequired('nonneg'),
  coat: wireRequired('nonneg'),
  alpha: wireRequired('nonneg'),
  emissionLinear: wireRequired('vec3'),
  ior: wireRequired('positive'),
  transmission: wireRequired('nonneg'),
} as const;
const STAGE_WIRE = {
  skyZenithRadiance: wireRequired('vec3'),
  skyHorizonRadiance: wireRequired('vec3'),
  skyIrradiance: wireRequired('vec3'),
  groundIrradiance: wireRequired('vec3'),
  directSpectralRatio: wireRequired('vec3'),
  skySpectralRatio: wireRequired('vec3'),
  exposureEv100: wireRequired('finite'),
  sunLux: wireRequired('nonneg'),
  sunElevationDeg: wireRequired('finite'),
  sunAzimuthDeg: wireRequired('finite'),
} as const;
const ATMOSPHERE_LAYER_WIRE = {
  id: wireRequired('text'),
  baseHeightM: wireRequired('nonneg'),
  topHeightM: wireRequired('positive'),
  rangeM: wireRequired('positive'),
  extinctionPerM: wireRequired('nonneg'),
  scatterAlbedo: wireRequired('nonneg'),
  phaseG: wireRequired('finite'),
} as const;
const ATMOSPHERE_WIRE = {
  clearAirM: wireRequired('nonneg'),
  mediaKind: wireRequired('enum', [...ART_DIRECTION_MEDIA_KINDS]),
  layers: wireRequired('list'),
} as const;
const CONTACT_WIRE = {
  minVisibility: wireRequired('nonneg'),
  maxDistanceM: wireRequired('positive'),
  minScaleM: wireRequired('positive'),
  referenceScaleM: wireRequired('positive'),
} as const;
const MOISTURE_WIRE = {
  albedoDarkening: wireRequired('nonneg'),
  roughnessDrop: wireRequired('nonneg'),
  wetRoughnessFloor: wireRequired('nonneg'),
  wetCoatMax: wireRequired('nonneg'),
  shelterDryCutoff: wireRequired('nonneg'),
} as const;

export type ArtDirectionMaterialId =
  | 'roof_slate'
  | 'roof_terracotta'
  | 'roof_thatch'
  | 'terrain_meadow'
  | 'terrain_soil'
  | 'terrain_rock'
  | 'foliage_canopy'
  | 'wood_bark'
  | 'road_cobble'
  | 'road_dirt'
  | 'road_asphalt'
  | 'wall_stone'
  | 'wall_plaster'
  | 'wall_brick'
  | 'wall_timber'
  | 'metal_iron'
  | 'glass_clear'
  | 'water_surface'
  | 'wet_stone'
  | 'terrain_snow';

export type ArtDirectionMicroReliefPolicy = 'detail' | 'none';

/** Bake-only physical micro-relief specification (excluded from serialized wire contract and Rust ABI). */
export interface ArtDirectionMicroReliefProfile {
  /** Dominant spatial frequency along U in cycles per metre. */
  readonly freqUCyclesPerM: number;
  /** Dominant spatial frequency along V in cycles per metre. */
  readonly freqVCyclesPerM: number;
  /** Target RMS micro-height in metres after macro removal (e.g. 0.35 mm = 0.00035 m). */
  readonly rmsHeightM: number;
  /** Bounded perceptual roughness delta per unit RMS relief signal (crest smoother, valley rougher). */
  readonly roughnessFromRelief: number;
  /** Explicit policy: 'detail' applies calibrated micro-relief; 'none' leaves authored optics untouched. */
  readonly policy: ArtDirectionMicroReliefPolicy;
}

const mkRelief = (
  freqUCyclesPerM: number,
  freqVCyclesPerM: number,
  rmsHeightM: number,
  roughnessFromRelief: number,
  policy: ArtDirectionMicroReliefPolicy = 'detail',
): ArtDirectionMicroReliefProfile =>
  Object.freeze({
    freqUCyclesPerM,
    freqVCyclesPerM,
    rmsHeightM,
    roughnessFromRelief,
    policy,
  });

/**
 * Bake-only micro-relief profiles keyed by canonical `ART_DIRECTION_PALETTE` material IDs.
 * Starting physical calibration values for a 1 m x 1 m voxel face; excluded from wire JSON.
 */
export const ART_DIRECTION_MICRO_RELIEF: Readonly<
  Record<ArtDirectionMaterialId, ArtDirectionMicroReliefProfile>
> = Object.freeze({
  roof_slate: mkRelief(32, 32, 0.0004, 0.018),
  roof_terracotta: mkRelief(40, 40, 0.00035, 0.02),
  roof_thatch: mkRelief(48, 12, 0.00065, 0.022),
  terrain_meadow: mkRelief(64, 64, 0.00045, 0.022),
  terrain_soil: mkRelief(32, 32, 0.00055, 0.018),
  terrain_rock: mkRelief(24, 24, 0.00075, 0.024),
  foliage_canopy: mkRelief(0, 0, 0, 0, 'none'),
  wood_bark: mkRelief(32, 8, 0.0006, 0.022),
  road_cobble: mkRelief(24, 24, 0.00095, 0.022),
  road_dirt: mkRelief(32, 32, 0.0005, 0.018),
  road_asphalt: mkRelief(48, 48, 0.0004, 0.02),
  wall_stone: mkRelief(24, 24, 0.00075, 0.022),
  wall_plaster: mkRelief(40, 40, 0.00025, 0.015),
  wall_brick: mkRelief(48, 48, 0.00055, 0.022),
  wall_timber: mkRelief(8, 32, 0.00035, 0.02),
  metal_iron: mkRelief(64, 64, 0.00004, 0.008),
  glass_clear: mkRelief(0, 0, 0, 0, 'none'),
  water_surface: mkRelief(0, 0, 0, 0, 'none'),
  wet_stone: mkRelief(24, 24, 0.00075, 0.022),
  terrain_snow: mkRelief(48, 48, 0.0003, 0.015),
});

const MICRO_RELIEF_BY_ID = new Map<string, ArtDirectionMicroReliefProfile>(
  Object.entries(ART_DIRECTION_MICRO_RELIEF),
);

const PALETTE_BY_ID = new Map<string, ArtDirectionMaterialSpec>(
  ART_DIRECTION_PALETTE.map((entry) => [entry.id, entry]),
);

const failLook = (message: string): never => {
  throw new Error(`ArtDirection: ${message}`);
};

/** True when `id` is one of the canonical `ART_DIRECTION_PALETTE` material IDs. */
export const isArtDirectionMaterialId = (id: string): id is ArtDirectionMaterialId =>
  PALETTE_BY_ID.has(id);

/** Fail-closed canonical material spec lookup (zero fallback ID or literal). */
export const getArtDirectionMaterial = (id: string): ArtDirectionMaterialSpec =>
  PALETTE_BY_ID.get(id) ?? failLook(`unknown material id '${id}'`);

/** Fail-closed bake-only micro-relief profile lookup (zero fallback ID or literal). */
export const getArtDirectionMicroRelief = (id: string): ArtDirectionMicroReliefProfile =>
  MICRO_RELIEF_BY_ID.get(id) ?? failLook(`unknown material id '${id}'`);

const requireRecord = (value: unknown, label: string): Readonly<Record<string, unknown>> =>
  isWireRecord(value) ? value : failLook(`${label} must be an object`);

const checkRecord = (
  value: unknown,
  wire: WireTable,
  label: string,
): Readonly<Record<string, unknown>> => {
  const err = wireRecordError(value, wire, label, true);
  if (err !== null) failLook(err);
  return requireRecord(value, label);
};

const asVec3 = (value: unknown, label: string): ArtDirectionRgb => {
  if (!Array.isArray(value) || value.length !== 3) failLook(`${label} must contain 3 values`);
  const [a, b, c] = value as readonly unknown[];
  return [Number(a), Number(b), Number(c)];
};

const checkRange = (v: number, lo: number, hi: number, label: string): void => {
  if (!Number.isFinite(v) || v < lo || v > hi) failLook(`${label} must be in [${lo}, ${hi}]`);
};

const checkVec3Range = (v: readonly unknown[], lo: number, hi: number, label: string): void => {
  if (v.length !== 3) failLook(`${label} must contain 3 values`);
  v.forEach((c, i) => checkRange(Number(c), lo, hi, `${label}[${i}]`));
};

const checkOptics = (
  id: string,
  state: ArtDirectionSurfaceState,
  albedo: ArtDirectionRgb,
  roughness: number,
  metallic: number,
  coat: number,
  transmission: number,
): void => {
  const b = ART_DIRECTION_BOUNDS;
  if (state === 'glass' || state === 'water') {
    checkVec3Range(albedo, 0, 1, `${id}.albedoLinear`);
    checkRange(
      roughness,
      0,
      state === 'glass' ? b.glassRoughnessMax : b.waterRoughnessMax,
      `${id}.roughness`,
    );
    if (transmission <= 0) failLook(`${id}.transmission must be > 0`);
    return;
  }
  if (metallic === 0) {
    checkVec3Range(albedo, b.nonmetalAlbedoMin, b.nonmetalAlbedoMax, `${id}.albedoLinear`);
    const minR = state === 'dry' ? b.dryRoughnessMin : b.wetRoughnessMin;
    checkRange(roughness, minR, b.dryRoughnessMax, `${id}.roughness`);
    if (state === 'dry' && coat > b.dryCoatMax) failLook(`${id}.coat must be 0 on dry nonmetal`);
    return;
  }
  checkVec3Range(albedo, b.nonmetalAlbedoMin, 1, `${id}.albedoLinear`);
  checkRange(roughness, b.metalRoughnessMin, 1, `${id}.roughness`);
  if (metallic < 1) {
    checkVec3Range(
      albedo.map((c) => c * (1 - metallic)),
      0,
      b.nonmetalAlbedoMax,
      `${id}.dielectricDiffuse`,
    );
    if (state === 'dry' && coat > b.dryCoatMax) failLook(`${id}.coat must be 0 on dry mixed metal`);
  }
};

/** Decodes one IEC 61966-2-1 sRGB channel in [0, 1] to linear light exactly once. */
export const srgbToLinear = (value: number): number => {
  checkRange(value, 0, 1, 'srgb');
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
};

/** Rec.709 relative linear luminance for a linear RGB triple. */
export const linearLuminance = (rgb: ArtDirectionRgb): number => {
  checkVec3Range(rgb, 0, Number.MAX_VALUE, 'rgb');
  const [wr, wg, wb] = ART_DIRECTION_COLOR_SPACE.lumaWeights;
  return wr * rgb[0] + wg * rgb[1] + wb * rgb[2];
};

const AREA_SLOTS = ART_DIRECTION_AREA_MASKS.tileSpan ** 2;
const AREA_PRIMARY_END = Math.round(ART_DIRECTION_AREA_MASKS.primary * AREA_SLOTS);
const AREA_SECONDARY_END =
  AREA_PRIMARY_END + Math.round(ART_DIRECTION_AREA_MASKS.secondary * AREA_SLOTS);

/** Deterministic 70/20/10 mask class derived from `ART_DIRECTION_AREA_MASKS` (zero seed/RNG). */
export const artDirectionAreaMaskAt = (x: number, y: number): ArtDirectionAreaClass => {
  if (!Number.isInteger(x) || !Number.isInteger(y))
    failLook('area mask coordinates must be integers');
  const span = ART_DIRECTION_AREA_MASKS.tileSpan;
  const slot = (((y * span + x) % AREA_SLOTS) + AREA_SLOTS) % AREA_SLOTS;
  return slot < AREA_PRIMARY_END ? 'primary' : slot < AREA_SECONDARY_END ? 'secondary' : 'accent';
};

const smoothstep01 = (t: number): number => {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};

const hgPhase = (cosTheta: number, g: number): number => {
  const g2 = g * g;
  return (1 - g2) / (4 * Math.PI * (1 + g2 - 2 * g * cosTheta) ** 1.5);
};

const layerPathLengthM = (
  layer: ArtDirectionAtmosphereLayer,
  clearAirM: number,
  distanceM: number,
  startHeightM: number,
  endHeightM: number,
): number => {
  const dh = endHeightM - startHeightM;
  if (dh === 0) {
    return startHeightM >= layer.baseHeightM && startHeightM <= layer.topHeightM
      ? Math.min(distanceM - clearAirM, layer.rangeM)
      : 0;
  }
  const t0 = (layer.baseHeightM - startHeightM) / dh;
  const t1 = (layer.topHeightM - startHeightM) / dh;
  const lo = Math.max(clearAirM, Math.min(t0, t1) * distanceM);
  const hi = Math.min(distanceM, Math.max(t0, t1) * distanceM);
  return hi > lo ? Math.min(hi - lo, layer.rangeM) : 0;
};

/** Exact piecewise integrated extinction and Henyey-Greenstein in-scatter with clear near air. */
export const evaluateAtmosphereSegment = (
  atmo: ArtDirectionAtmosphere,
  distanceM: number,
  startHeightM: number,
  endHeightM: number = startHeightM,
  cosTheta: number = 1,
): ArtDirectionAtmosphereSample => {
  checkRange(distanceM, 0, Number.MAX_VALUE, 'distanceM');
  if (!Number.isFinite(startHeightM) || !Number.isFinite(endHeightM)) {
    failLook('heights must be finite');
  }
  checkRange(cosTheta, -1, 1, 'cosTheta');
  if (atmo.mediaKind === 'clear' || distanceM <= atmo.clearAirM) {
    return { opticalDepth: 0, transmittance: 1, inScatterWeight: 0 };
  }
  let opticalDepth = 0;
  let scatterSum = 0;
  for (const layer of atmo.layers) {
    const segM = layerPathLengthM(layer, atmo.clearAirM, distanceM, startHeightM, endHeightM);
    const tau = segM * layer.extinctionPerM;
    if (tau > 0) {
      opticalDepth += tau;
      scatterSum += tau * layer.scatterAlbedo * hgPhase(cosTheta, layer.phaseG);
    }
  }
  if (opticalDepth === 0) return { opticalDepth: 0, transmittance: 1, inScatterWeight: 0 };
  const transmittance = Math.exp(-opticalDepth);
  return {
    opticalDepth,
    transmittance,
    inScatterWeight: (scatterSum / opticalDepth) * (1 - transmittance),
  };
};

/** Smooth contact visibility attenuation vs distance and resolved feature scale. */
export const evaluateContactVisibility = (
  contact: ArtDirectionContact,
  distanceM: number,
  scaleM: number,
): number => {
  checkRange(distanceM, 0, Number.MAX_VALUE, 'distanceM');
  if (!Number.isFinite(scaleM) || scaleM <= 0) failLook('scaleM must be finite and > 0');
  const distFade = 1 - smoothstep01(distanceM / contact.maxDistanceM);
  const scaleSpan = contact.referenceScaleM - contact.minScaleM;
  const scaleWeight = smoothstep01((scaleM - contact.minScaleM) / scaleSpan);
  return 1 - (1 - contact.minVisibility) * distFade * scaleWeight;
};

/** Applies shelter-attenuated moisture response on a material following combinationOrder. */
export const evaluateSurfaceResponse = (
  moisture: ArtDirectionMoisture,
  mat: ArtDirectionMaterialSpec,
  localMoisture: number,
  skyExposure: number,
): ArtDirectionSurfaceSample => {
  checkRange(localMoisture, 0, 1, 'localMoisture');
  checkRange(skyExposure, 0, 1, 'skyExposure');
  if (skyExposure <= moisture.shelterDryCutoff || localMoisture === 0) {
    return {
      effectiveWetness: 0,
      albedoLinear: [mat.albedoLinear[0], mat.albedoLinear[1], mat.albedoLinear[2]],
      roughness: mat.roughness,
      coat: mat.coat,
    };
  }
  const shelterFactor = (skyExposure - moisture.shelterDryCutoff) / (1 - moisture.shelterDryCutoff);
  const effectiveWetness = localMoisture * shelterFactor;
  if (mat.surfaceState === 'glass' || mat.surfaceState === 'water') {
    return {
      effectiveWetness,
      albedoLinear: [mat.albedoLinear[0], mat.albedoLinear[1], mat.albedoLinear[2]],
      roughness: mat.roughness,
      coat: mat.coat,
    };
  }
  const darken = 1 - effectiveWetness * moisture.albedoDarkening * (1 - mat.metallic);
  const wetRough = Math.max(
    moisture.wetRoughnessFloor,
    mat.roughness * (1 - moisture.roughnessDrop),
  );
  const roughness = mat.roughness + (wetRough - mat.roughness) * effectiveWetness;
  const coatTarget = Math.max(mat.coat, moisture.wetCoatMax * (1 - mat.metallic));
  const coat = mat.coat + (coatTarget - mat.coat) * effectiveWetness;
  return {
    effectiveWetness,
    albedoLinear: [
      mat.albedoLinear[0] * darken,
      mat.albedoLinear[1] * darken,
      mat.albedoLinear[2] * darken,
    ],
    roughness,
    coat,
  };
};

const checkExactTable = (
  value: unknown,
  expected: Readonly<Record<string, unknown>>,
  label: string,
): void => {
  const rec = requireRecord(value, label);
  const keys = Object.keys(expected);
  if (Object.keys(rec).length !== keys.length) failLook(`${label} key set mismatch`);
  for (const key of keys) {
    if (!Object.hasOwn(rec, key)) failLook(`${label} is missing required field '${key}'`);
    const exp = expected[key];
    const got = rec[key];
    const ok = Array.isArray(exp)
      ? Array.isArray(got) && got.length === exp.length && exp.every((v, i) => got[i] === v)
      : got === exp;
    if (!ok) failLook(`${label}.${key} mismatch: expected ${String(exp)}, got ${String(got)}`);
  }
};

const checkBands = (value: unknown): Readonly<Record<ArtDirectionBandId, ArtDirectionBand>> => {
  const rec = requireRecord(value, 'luminanceBands');
  if (Object.keys(rec).length !== ART_DIRECTION_BAND_ORDER.length) {
    failLook('luminanceBands key set mismatch');
  }
  const out: Partial<Record<ArtDirectionBandId, ArtDirectionBand>> = {};
  let prevMax = -Infinity;
  for (const id of ART_DIRECTION_BAND_ORDER) {
    if (!Object.hasOwn(rec, id)) failLook(`luminanceBands missing '${id}'`);
    const b = checkRecord(rec[id], BAND_WIRE, `luminanceBands.${id}`);
    const lo = Number(b.min);
    const hi = Number(b.max);
    checkRange(lo, 0, 1, `luminanceBands.${id}.min`);
    checkRange(hi, 0, 1, `luminanceBands.${id}.max`);
    if (hi <= lo || lo < prevMax) failLook(`luminanceBands.${id} is inverted or overlaps`);
    prevMax = hi;
    out[id] = { min: lo, max: hi };
  }
  return {
    roofs: out.roofs!,
    terrain: out.terrain!,
    roads: out.roads!,
    walls: out.walls!,
  };
};

/** Validates one material entry against physical reflectance, roughness, coat and band rules. */
export const validateArtDirectionMaterial = (
  value: unknown,
  bands: Readonly<Record<ArtDirectionBandId, ArtDirectionBand>> = ART_DIRECTION_LUMINANCE_BANDS,
  tolerance: number = ART_DIRECTION_BOUNDS.defaultLuminanceTolerance,
): ArtDirectionMaterialSpec => {
  const rec = requireRecord(value, 'material');
  const rawBand = rec.band;
  const normalized = rawBand === null ? { ...rec, band: 'roofs' } : rec;
  checkRecord(normalized, MATERIAL_WIRE, 'material');
  const id = String(rec.id);
  const canonical = PALETTE_BY_ID.get(id) ?? failLook(`unknown material id '${id}'`);
  if (rawBand !== canonical.band) failLook(`${id}.band must be ${String(canonical.band)}`);
  const state = String(rec.surfaceState) as ArtDirectionSurfaceState;
  const areaClass = String(rec.areaClass) as ArtDirectionAreaClass;
  const albedo = asVec3(rec.albedoLinear, `${id}.albedoLinear`);
  const emission = asVec3(rec.emissionLinear, `${id}.emissionLinear`);
  const roughness = Number(rec.roughness);
  const metallic = Number(rec.metallic);
  const coat = Number(rec.coat);
  const alpha = Number(rec.alpha);
  const ior = Number(rec.ior);
  const transmission = Number(rec.transmission);
  checkRange(metallic, 0, 1, `${id}.metallic`);
  checkRange(coat, 0, 1, `${id}.coat`);
  checkRange(alpha, 0, 1, `${id}.alpha`);
  checkRange(ior, 1, 4, `${id}.ior`);
  checkRange(transmission, 0, 1, `${id}.transmission`);
  checkVec3Range(emission, 0, Number.MAX_VALUE, `${id}.emissionLinear`);
  checkOptics(id, state, albedo, roughness, metallic, coat, transmission);
  if (canonical.band !== null) {
    const band = bands[canonical.band];
    const y = linearLuminance(albedo);
    if (y < band.min * (1 - tolerance) || y > band.max * (1 + tolerance)) {
      failLook(`${id} luminance ${y.toFixed(4)} outside band ${canonical.band}`);
    }
  }
  return {
    id,
    index: Number(rec.index),
    band: canonical.band,
    areaClass,
    surfaceState: state,
    albedoLinear: albedo,
    roughness,
    metallic,
    coat,
    alpha,
    emissionLinear: emission,
    ior,
    transmission,
  };
};

const checkExactStringList = (got: unknown, expected: readonly string[], label: string): void => {
  const list = got as readonly unknown[];
  if (list.length !== expected.length || expected.some((item, i) => list[i] !== item)) {
    failLook(`${label} mismatch`);
  }
};

const checkSpectralRatio = (
  vec: ArtDirectionRgb,
  source: ArtDirectionRgb | null,
  label: string,
): void => {
  checkVec3Range(vec, 0, 1, label);
  const maxC = Math.max(vec[0], vec[1], vec[2]);
  if (source === null) {
    if (maxC !== 0 && Math.abs(maxC - 1) > 1e-6)
      failLook(`${label} must normalize max channel to 1`);
    return;
  }
  const srcMax = Math.max(source[0], source[1], source[2]);
  if (srcMax === 0) {
    if (maxC !== 0) failLook(`${label} must be [0, 0, 0] when source is zero`);
    return;
  }
  for (let i = 0; i < 3; i += 1) {
    if (Math.abs(vec[i] - source[i] / srcMax) > 1e-6) failLook(`${label} mismatch with irradiance`);
  }
};

const readStage = (raw: unknown, stage: WorldTimeStage): ArtDirectionStageSpec => {
  const s = checkRecord(raw, STAGE_WIRE, `stages.${stage}`);
  const readRad = (key: string): ArtDirectionRgb => {
    const vec = asVec3(s[key], `stages.${stage}.${key}`);
    checkVec3Range(vec, 0, Number.MAX_VALUE, `stages.${stage}.${key}`);
    return vec;
  };
  const skyIrradiance = readRad('skyIrradiance');
  const directSpectralRatio = asVec3(s.directSpectralRatio, `stages.${stage}.directSpectralRatio`);
  const skySpectralRatio = asVec3(s.skySpectralRatio, `stages.${stage}.skySpectralRatio`);
  checkSpectralRatio(directSpectralRatio, null, `stages.${stage}.directSpectralRatio`);
  checkSpectralRatio(skySpectralRatio, skyIrradiance, `stages.${stage}.skySpectralRatio`);
  const exposureEv100 = Number(s.exposureEv100);
  const sunElevationDeg = Number(s.sunElevationDeg);
  const sunAzimuthDeg = Number(s.sunAzimuthDeg);
  checkRange(
    exposureEv100,
    ART_DIRECTION_BOUNDS.exposureEv100Min,
    ART_DIRECTION_BOUNDS.exposureEv100Max,
    `stages.${stage}.exposureEv100`,
  );
  checkRange(sunElevationDeg, -90, 90, `stages.${stage}.sunElevationDeg`);
  checkRange(sunAzimuthDeg, 0, 360, `stages.${stage}.sunAzimuthDeg`);
  return {
    skyZenithRadiance: readRad('skyZenithRadiance'),
    skyHorizonRadiance: readRad('skyHorizonRadiance'),
    skyIrradiance,
    groundIrradiance: readRad('groundIrradiance'),
    directSpectralRatio,
    skySpectralRatio,
    exposureEv100,
    sunLux: Number(s.sunLux),
    sunElevationDeg,
    sunAzimuthDeg,
  };
};

const readStages = (value: unknown): Readonly<Record<WorldTimeStage, ArtDirectionStageSpec>> => {
  const rec = requireRecord(value, 'stages');
  if (Object.keys(rec).length !== WORLD_TIME_STAGES.length) failLook('stages key set mismatch');
  for (const stage of WORLD_TIME_STAGES) {
    if (!Object.hasOwn(rec, stage)) failLook(`stages missing '${stage}'`);
  }
  return {
    dawn: readStage(rec.dawn, 'dawn'),
    noon: readStage(rec.noon, 'noon'),
    golden_hour: readStage(rec.golden_hour, 'golden_hour'),
    night: readStage(rec.night, 'night'),
  };
};

const readAtmosphere = (value: unknown): ArtDirectionAtmosphere => {
  const a = checkRecord(value, ATMOSPHERE_WIRE, 'atmosphere');
  const clearAirM = Number(a.clearAirM);
  if (clearAirM < ART_DIRECTION_BOUNDS.clearAirMinM) {
    failLook(`atmosphere.clearAirM must be >= ${ART_DIRECTION_BOUNDS.clearAirMinM}`);
  }
  const mediaKind = String(a.mediaKind) as ArtDirectionMediaKind;
  const rawLayers = a.layers as readonly unknown[];
  if (mediaKind === 'clear') {
    if (rawLayers.length !== 0) failLook('atmosphere.layers must be empty when mediaKind is clear');
    return { clearAirM, mediaKind, layers: [] };
  }
  if (rawLayers.length === 0)
    failLook('atmosphere.layers must be non-empty when mediaKind is authored');
  let prevTop = 0;
  const layers = rawLayers.map((raw, i) => {
    const l = checkRecord(raw, ATMOSPHERE_LAYER_WIRE, `atmosphere.layers[${i}]`);
    const baseHeightM = Number(l.baseHeightM);
    const topHeightM = Number(l.topHeightM);
    const scatterAlbedo = Number(l.scatterAlbedo);
    const phaseG = Number(l.phaseG);
    if (topHeightM <= baseHeightM)
      failLook(`atmosphere.layers[${i}] topHeightM must exceed baseHeightM`);
    if (i > 0 && baseHeightM > prevTop) failLook(`atmosphere.layers[${i}] leaves a vertical gap`);
    checkRange(scatterAlbedo, 0, 1, `atmosphere.layers[${i}].scatterAlbedo`);
    checkRange(
      phaseG,
      -ART_DIRECTION_BOUNDS.phaseGAbsMax,
      ART_DIRECTION_BOUNDS.phaseGAbsMax,
      `atmosphere.layers[${i}].phaseG`,
    );
    prevTop = Math.max(prevTop, topHeightM);
    return {
      id: String(l.id),
      baseHeightM,
      topHeightM,
      rangeM: Number(l.rangeM),
      extinctionPerM: Number(l.extinctionPerM),
      scatterAlbedo,
      phaseG,
    };
  });
  return { clearAirM, mediaKind, layers };
};

const readContact = (value: unknown): ArtDirectionContact => {
  const c = checkRecord(value, CONTACT_WIRE, 'contact');
  const minVisibility = Number(c.minVisibility);
  const minScaleM = Number(c.minScaleM);
  const referenceScaleM = Number(c.referenceScaleM);
  checkRange(minVisibility, 0, 1, 'contact.minVisibility');
  if (referenceScaleM <= minScaleM) failLook('contact.referenceScaleM must exceed minScaleM');
  return { minVisibility, maxDistanceM: Number(c.maxDistanceM), minScaleM, referenceScaleM };
};

const readMoisture = (value: unknown): ArtDirectionMoisture => {
  const m = checkRecord(value, MOISTURE_WIRE, 'moisture');
  const albedoDarkening = Number(m.albedoDarkening);
  const roughnessDrop = Number(m.roughnessDrop);
  const wetRoughnessFloor = Number(m.wetRoughnessFloor);
  const wetCoatMax = Number(m.wetCoatMax);
  const shelterDryCutoff = Number(m.shelterDryCutoff);
  checkRange(albedoDarkening, 0, 1, 'moisture.albedoDarkening');
  checkRange(roughnessDrop, 0, 1, 'moisture.roughnessDrop');
  checkRange(wetRoughnessFloor, 0, 1, 'moisture.wetRoughnessFloor');
  checkRange(wetCoatMax, 0, 1, 'moisture.wetCoatMax');
  if (shelterDryCutoff >= 1) failLook('moisture.shelterDryCutoff must be < 1');
  return { albedoDarkening, roughnessDrop, wetRoughnessFloor, wetCoatMax, shelterDryCutoff };
};

/** Fail-closed parser for the canonical `artDirection` manifest section. */
export const readArtDirectionContract = (value: unknown): ArtDirectionContract => {
  const doc = checkRecord(value, CONTRACT_WIRE, 'artDirection');
  checkExactTable(doc.colorSpace, ART_DIRECTION_COLOR_SPACE, 'artDirection.colorSpace');
  checkExactTable(doc.units, ART_DIRECTION_UNITS, 'artDirection.units');
  checkExactStringList(doc.precedence, ART_DIRECTION_PRECEDENCE, 'artDirection.precedence');
  checkExactStringList(
    doc.combinationOrder,
    ART_DIRECTION_COMBINATION_ORDER,
    'artDirection.combinationOrder',
  );
  const tol = Number(doc.luminanceTolerance);
  checkRange(
    tol,
    ART_DIRECTION_BOUNDS.luminanceToleranceMin,
    ART_DIRECTION_BOUNDS.luminanceToleranceMax,
    'artDirection.luminanceTolerance',
  );
  const bands = checkBands(doc.luminanceBands);
  checkExactTable(doc.areaMasks, { ...ART_DIRECTION_AREA_MASKS }, 'artDirection.areaMasks');
  checkExactTable(
    doc.mipSemantics,
    { ...ART_DIRECTION_MIP_SEMANTICS },
    'artDirection.mipSemantics',
  );
  const rawPalette = doc.palette as readonly unknown[];
  if (rawPalette.length !== ART_DIRECTION_PALETTE.length)
    failLook('artDirection.palette length mismatch');
  const seen = new Set<string>();
  const palette = rawPalette.map((m, i) => {
    const spec = validateArtDirectionMaterial(m, bands, tol);
    if (spec.index !== i || seen.has(spec.id))
      failLook(`artDirection.palette index/id error at ${i}`);
    seen.add(spec.id);
    return spec;
  });
  return {
    schemaVersion: ART_DIRECTION_SCHEMA_VERSION,
    colorSpace: ART_DIRECTION_COLOR_SPACE,
    units: ART_DIRECTION_UNITS,
    precedence: ART_DIRECTION_PRECEDENCE,
    combinationOrder: ART_DIRECTION_COMBINATION_ORDER,
    luminanceTolerance: tol,
    luminanceBands: bands,
    areaMasks: ART_DIRECTION_AREA_MASKS,
    mipSemantics: ART_DIRECTION_MIP_SEMANTICS,
    palette,
    stages: readStages(doc.stages),
    atmosphere: readAtmosphere(doc.atmosphere),
    contact: readContact(doc.contact),
    moisture: readMoisture(doc.moisture),
  };
};

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (isWireRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
  }
  if (typeof value === 'number' && !Number.isFinite(value))
    failLook('nonfinite number in wire output');
  return Object.is(value, -0) ? 0 : value;
};

/** Canonical sorted-key JSON wire string identical across TypeScript and Rust consumers. */
export const serializeArtDirectionContract = (contract: ArtDirectionContract): string =>
  JSON.stringify(canonicalize(readArtDirectionContract(contract)));

export const ART_DIRECTION_VECTORS = Object.freeze({
  canonical: DEFAULT_ART_DIRECTION_CONTRACT,
  materials: Object.freeze([
    mkMat('roof_slate', 0, 'roofs', 'secondary', 'dry', [0.06, 0.06, 0.06], 0.78),
    mkMat('wall_plaster', 12, 'walls', 'accent', 'dry', [0.56, 0.56, 0.56], 0.95),
    mkMat('metal_iron', 15, null, 'accent', 'dry', [0.8, 0.78, 0.72], 0.42, { metallic: 0.5 }),
    mkMat('wet_stone', 18, null, 'secondary', 'wet', [0.22, 0.22, 0.21], 0.22, { coat: 0.7 }),
    mkMat('glass_clear', 16, null, 'accent', 'glass', [0.9, 0.92, 0.94], 0.04, {
      coat: 0.6,
      alpha: 0.3,
      emissionLinear: [0.05, 0.04, 0.02],
      ior: 1.52,
      transmission: 0.92,
    }),
  ]),
  expectedWire: Object.freeze({
    srgb128Linear: 0.21586050011389926,
    maskCounts100: Object.freeze({ primary: 70, secondary: 20, accent: 10 }),
    opticalDepth40m: 0,
    opticalDepth40_01mAt10m: 0.000018,
    opticalDepth140mAt10m: 0.18,
    opticalDepth140mAt70m: 0.25,
    opticalDepth140mAt200m: 0.07,
    opticalDepthSlant0To160At200m: 0.1955,
    contactMid: 0.675,
    wetWallStoneAlbedo: Object.freeze([0.2436, 0.2436, 0.232] as const),
    wetWallStoneRoughness: 0.2975,
    noonExposureEv100: 9.7,
    noonSunLux: 10000,
    clearAirM: 40,
    tolerances: Object.freeze({ float: 1e-12, ratio: 1e-6 }),
  }),
});
