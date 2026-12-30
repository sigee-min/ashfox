/**
 * Canonical engine-agnostic look contract (Layer 1 spec SSOT).
 *
 * Two authorities, never duplicated:
 * - Look presets (what a scene looks like) are authored once as `.ashfox`
 *   records in std/core/look/presets. ResolvedLook is the compiled result of
 *   a preset plus a source's overrides.
 * - Quality tiers (how much a runtime spends) live only in
 *   `STOCK_QUALITY`; any value that differs between tiers lives here.
 */
import type { PlanetProfile } from './atmo.ts';
import { STOCK_QUALITY, type LookQualityTier } from './quality.ts';
export { STOCK_QUALITY, type LookQualityTier };
export type { LookQualitySpec } from './quality.ts';
import type { TimeKey, WorldTimeStage } from './timeStages.ts';

export type LookPresetId = string;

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

/** Projects geometric error (metres) to its reference switch distance at 720p, 60 deg FOV. */
export const projectLodReferenceDistance = (
  errorM: number,
  tierIndex: number,
  quality: LookQualityTier = LOD_REFERENCE_QUALITY,
): number => {
  if (!(errorM > 0)) return 0;
  if (!Number.isFinite(errorM)) return Infinity;
  const tols = STOCK_QUALITY[quality].lodPixelErrors;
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
  const tols = STOCK_QUALITY[quality].lodPixelErrors;
  const tol = tols[Math.min(tols.length - 1, Math.max(0, tierIndex - 1))]!;
  return (distanceM * tol) / LOD_REFERENCE_SCALE_PX;
};

/** Linear RGB multiplier triple. */
export type LookRgb = readonly [number, number, number];
/** sRGB byte triple (0..255). */
export type LookRgb8 = readonly [number, number, number];

/** Initial key in the authored timeline. */
export type LookAnchorStage = WorldTimeStage;

export interface StagePhotometry {
  readonly sunLux: number;
  readonly moonLux: number;
  readonly skyCdM2: number;
  readonly ev100: number;
  readonly minEv100: number;
  readonly maxEv100: number;
}

export interface LookTimeKey extends TimeKey {
  readonly photometry: StagePhotometry;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly skyColor: string;
  readonly horizonColor: string;
  readonly fogColor: string;
  readonly fogDensity: number;
  readonly ambientRgb: LookRgb;
}

/** A preset design resolved with a source's overrides: the one object every look reader reads. */
export interface ResolvedLook {
  readonly planet: PlanetProfile;
  readonly timeline: readonly LookTimeKey[];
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
