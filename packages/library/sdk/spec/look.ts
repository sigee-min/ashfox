/**
 * Canonical engine-agnostic look contract (Layer 1 spec SSOT).
 *
 * Two authorities, never duplicated:
 * - Look presets (what a scene looks like) are authored once as `.ashfox`
 *   records in std/core/look/presets. ResolvedLook is the compiled result of
 *   a preset plus a source's overrides.
 * - Quality tiers (how much a runtime spends) live only in
 *   `LOOK_QUALITY_TIERS`; any value that differs between tiers lives here.
 */
import { WORLD_TIME_STAGES, type WorldTimeStage } from './timeStages.ts';

export type LookPresetId = string;

export type LookQualityTier = 'ultra' | 'high' | 'balanced' | 'mobile';

/** Reference physical viewport height (px) for serialized LOD distance metadata. */
export const LOD_REFERENCE_VIEWPORT_HEIGHT_PX = 720;
/** Reference vertical FOV (deg) for serialized LOD distance metadata. */
export const LOD_REFERENCE_FOV_DEG = 60;
/** Reference perspective projection scale |Pyy| = 1 / tan(fov / 2). */
export const LOD_REFERENCE_PYY = 1 / Math.tan((LOD_REFERENCE_FOV_DEG * Math.PI) / 360);
/** Reference pixel projection scale H * |Pyy| / 2 at 720p, 60 deg vertical FOV. */
export const LOD_REFERENCE_SCALE_PX = (LOD_REFERENCE_VIEWPORT_HEIGHT_PX * LOD_REFERENCE_PYY) / 2;
/** Quality tier whose pixel tolerances anchor serialized reference LOD distances. */
export const LOD_REFERENCE_QUALITY: LookQualityTier = 'balanced';

/** Per-tier runtime budget every engine SDK picks from. */
export interface LookQualitySpec {
  /** Requested cascade count. The native adapter maps unsupported counts to available modes. */
  readonly csmCascades: 1 | 2 | 3 | 4;
  readonly csmMapSize: 1024 | 2048;
  readonly csmMaxFar: number;
  readonly shadowFilter: 'pcf' | 'pcss';
  /** Parallax occlusion steps; 0 = off. */
  readonly pomSteps: number;
  readonly pomShadowSteps: number;
  readonly cloudLayers: 1 | 2 | 3;
  readonly msaaSamples: 0 | 2 | 4;
  readonly alphaToCoverage: boolean;
  readonly maxPointLights: number;
  readonly shadowedPointLights: 0 | 1 | 2;
  /** Maximum dirty cube faces rendered per frame, across the point-light pool. */
  readonly pointShadowFacesPerFrame: number;
  readonly ambientParticlesMax: number;
  readonly ambientDrawCallsMax: number;
  readonly ambientSoft: boolean;
  readonly ambientLit: boolean;
  readonly ambientDistanceM: number;
  readonly ambientVoicesMax: number;
  readonly surfaceBevel: boolean;
  readonly surfaceBorders: boolean;
  readonly surfaceWeathering: boolean;
  readonly surfaceVariation: boolean;
  /** Apply class clearcoat to direct lighting using the shaded terrain normal. */
  readonly surfaceClearcoat: boolean;
  /** Distance in metres where surface detail normal and micro-roughness fade to zero; 0 = off. */
  readonly surfaceDetailFadeM: number;
  readonly waterCausticOctaves: 1 | 2;
  /** Maximum active camera-local weather particles (precipitation + splashes). */
  readonly weatherParticlesMax: number;
  /** Whether rain spawns surface splash particles from the occlusion map. */
  readonly weatherSplashes: boolean;
  /** Ordered projected pixel-error tolerances [LOD0->LOD1, LOD1->LOD2] in physical pixels. */
  readonly lodPixelErrors: readonly [number, number];
}

/** Quality tier table; `balanced` matches the shipped single-tier CSM budget. */
export const LOOK_QUALITY_TIERS: Readonly<Record<LookQualityTier, LookQualitySpec>> = Object.freeze(
  {
    ultra: Object.freeze({
      csmCascades: 4,
      csmMapSize: 2048,
      csmMaxFar: 220,
      shadowFilter: 'pcss',
      pomSteps: 16,
      pomShadowSteps: 8,
      cloudLayers: 3,
      msaaSamples: 4,
      alphaToCoverage: true,
      maxPointLights: 32,
      shadowedPointLights: 2,
      pointShadowFacesPerFrame: 6,
      ambientParticlesMax: 65536,
      ambientDrawCallsMax: 8,
      ambientSoft: true,
      ambientLit: true,
      ambientDistanceM: 128,
      surfaceBevel: true,
      surfaceBorders: true,
      surfaceWeathering: true,
      surfaceVariation: true,
      surfaceDetailFadeM: 24,
      surfaceClearcoat: true,
      ambientVoicesMax: 48,
      waterCausticOctaves: 2,
      weatherParticlesMax: 16384,
      weatherSplashes: true,
      lodPixelErrors: Object.freeze([2.5, 3.0] as const),
    }),
    high: Object.freeze({
      csmCascades: 3,
      csmMapSize: 2048,
      csmMaxFar: 180,
      shadowFilter: 'pcss',
      pomSteps: 8,
      pomShadowSteps: 6,
      cloudLayers: 2,
      msaaSamples: 4,
      alphaToCoverage: true,
      maxPointLights: 24,
      shadowedPointLights: 2,
      pointShadowFacesPerFrame: 3,
      ambientParticlesMax: 32768,
      ambientDrawCallsMax: 8,
      ambientSoft: true,
      ambientLit: true,
      ambientDistanceM: 96,
      surfaceBevel: true,
      surfaceBorders: true,
      surfaceWeathering: true,
      surfaceVariation: true,
      surfaceDetailFadeM: 16,
      surfaceClearcoat: true,
      ambientVoicesMax: 32,
      waterCausticOctaves: 2,
      weatherParticlesMax: 8192,
      weatherSplashes: true,
      lodPixelErrors: Object.freeze([3.5, 4.0] as const),
    }),
    balanced: Object.freeze({
      csmCascades: 2,
      csmMapSize: 1024,
      csmMaxFar: 145,
      shadowFilter: 'pcss',
      pomSteps: 6,
      pomShadowSteps: 4,
      cloudLayers: 2,
      msaaSamples: 2,
      alphaToCoverage: true,
      maxPointLights: 16,
      shadowedPointLights: 1,
      pointShadowFacesPerFrame: 2,
      ambientParticlesMax: 16384,
      ambientDrawCallsMax: 8,
      ambientSoft: true,
      ambientLit: true,
      ambientDistanceM: 72,
      surfaceBevel: true,
      surfaceBorders: true,
      surfaceWeathering: true,
      surfaceVariation: true,
      surfaceDetailFadeM: 8,
      surfaceClearcoat: false,
      ambientVoicesMax: 24,
      waterCausticOctaves: 1,
      weatherParticlesMax: 4096,
      weatherSplashes: true,
      lodPixelErrors: Object.freeze([7.5, 7.8] as const),
    }),
    mobile: Object.freeze({
      csmCascades: 1,
      csmMapSize: 1024,
      csmMaxFar: 96,
      shadowFilter: 'pcf',
      pomSteps: 0,
      pomShadowSteps: 0,
      cloudLayers: 1,
      msaaSamples: 0,
      alphaToCoverage: false,
      maxPointLights: 8,
      shadowedPointLights: 0,
      pointShadowFacesPerFrame: 0,
      ambientParticlesMax: 4096,
      ambientDrawCallsMax: 8,
      ambientSoft: false,
      ambientLit: false,
      ambientDistanceM: 48,
      surfaceBevel: false,
      surfaceBorders: false,
      surfaceWeathering: false,
      surfaceVariation: true,
      surfaceDetailFadeM: 0,
      surfaceClearcoat: false,
      ambientVoicesMax: 12,
      waterCausticOctaves: 1,
      weatherParticlesMax: 1024,
      weatherSplashes: false,
      lodPixelErrors: Object.freeze([10, 12] as const),
    }),
  },
);

/** Projects geometric error (metres) to its reference switch distance at 720p, 60 deg FOV. */
export const projectLodReferenceDistance = (
  errorM: number,
  tierIndex: number,
  quality: LookQualityTier = LOD_REFERENCE_QUALITY,
): number => {
  if (!(errorM > 0)) return 0;
  if (!Number.isFinite(errorM)) return Infinity;
  const tols = LOOK_QUALITY_TIERS[quality].lodPixelErrors;
  const tol = tols[Math.min(tols.length - 1, Math.max(0, tierIndex - 1))]!;
  return (errorM * LOD_REFERENCE_SCALE_PX) / tol;
};

/** Inverts a serialized reference switch distance back to geometric error (metres). */
export const lodErrorFromReferenceDistance = (
  distanceM: number,
  tierIndex: number,
  quality: LookQualityTier = LOD_REFERENCE_QUALITY,
): number => {
  if (!(distanceM > 0)) return 0;
  if (!Number.isFinite(distanceM)) return Infinity;
  const tols = LOOK_QUALITY_TIERS[quality].lodPixelErrors;
  const tol = tols[Math.min(tols.length - 1, Math.max(0, tierIndex - 1))]!;
  return (distanceM * tol) / LOD_REFERENCE_SCALE_PX;
};

/** Linear RGB multiplier triple. */
export type LookRgb = readonly [number, number, number];
/** sRGB byte triple (0..255). */
export type LookRgb8 = readonly [number, number, number];

/** Diurnal stage a look describes; the other stages are derived from it. */
export const LOOK_ANCHOR_STAGES = WORLD_TIME_STAGES;
export type LookAnchorStage = WorldTimeStage;

export interface StagePhotometry {
  readonly sunLux: number;
  readonly moonLux: number;
  readonly skyCdM2: number;
  readonly ev100: number;
  readonly minEv100: number;
  readonly maxEv100: number;
}

/** A preset design resolved with a source's overrides: the one object every look reader reads. */
export interface ResolvedLook {
  /** One entry per WORLD_TIME_STAGES anchor, in clock order. */
  readonly photometry: readonly StagePhotometry[];
  /** Std preset id, or `<alias>.<Design>` for an imported user design. */
  readonly preset: string;
  readonly sky: {
    readonly zenithRgb: LookRgb8;
    readonly horizonRgb: LookRgb8;
    readonly haloRgb: LookRgb8;
    readonly horizonGlow: number;
    readonly alpenglow: number;
    readonly mieHalo: number;
  };
  readonly sun: {
    /** Key light colour times intensity. */
    readonly keyRgb: LookRgb;
    readonly elevationDeg: number;
    readonly azimuthDeg: number;
  };
  readonly bounce: {
    /** Cool sky fill in shadow. */
    readonly skyRgb: LookRgb;
    readonly groundRgb: LookRgb8;
    /** Runtime ambient light of the anchor stage. */
    readonly ambientRgb: LookRgb;
  };
  readonly fog: {
    readonly color: string;
    readonly density: number;
    readonly heightFalloff: number;
  };
  readonly clouds: {
    readonly altitude: number;
    readonly coverage: number;
    readonly density?: number;
    readonly contrast?: number;
  };
  /** Optional low valley mist band; only sources declare it. */
  readonly valleyMist?: { readonly altitude: number; readonly density: number };
  /** Optional physical weather initial state declared in `look { weather { ... } }`. */
  readonly weather?: {
    readonly rain: number;
    readonly wetness: number;
    readonly puddleLevel: number;
    readonly rippleRate: number;
  };
  readonly exposureEv: number;
  readonly grade: {
    readonly saturation?: number;
    readonly shadowFade?: number;
    readonly highlightFade?: number;
    readonly contrast?: number;
  };
  readonly blockLightRgb: LookRgb8;
  readonly nightEmissiveGain: number;
  readonly anchorStage: LookAnchorStage;
}
