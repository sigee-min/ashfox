/**
 * Canonical engine-agnostic look contract (Layer 1 spec SSOT).
 *
 * Two authorities, never duplicated:
 * - Look presets (what a scene looks like) are authored once as `.ashfox`
 *   designs in `packages/library/std/core/look/presets.ashfox`; `LOOK_PRESET_IDS`
 *   names the shipped std presets and `ResolvedLook` is the compiled result of
 *   a preset plus a source's overrides.
 * - Quality tiers (how much a runtime spends) live only in
 *   `LOOK_QUALITY_TIERS`; any value that differs between tiers lives here.
 */
import { WORLD_TIME_STAGES, type WorldTimeStage } from './timeStages.ts';

/** Shipped `std/core/look/presets` design ids; a bare `look { preset = <id>; }` resolves here. */
export const LOOK_PRESET_IDS = [
  'sunlit_voxel',
  'golden_hour',
  'modern_daylight',
  'moonlit_lantern',
  'overcast_moody',
] as const;
export type LookPresetId = (typeof LOOK_PRESET_IDS)[number];

/** Preset a source gets when it declares no `look` block. */
export const DEFAULT_LOOK_PRESET: LookPresetId = 'sunlit_voxel';

export type LookQualityTier = 'ultra' | 'high' | 'balanced' | 'mobile';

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
  /** Screen-space reflection resolution and traversal limits. */
  readonly ssrScale: 0 | 0.25 | 0.5;
  readonly ssrHizLevels: number;
  readonly ssrMaxIterations: number;
  readonly ssrRefineSteps: number;
  /** GTAO render scale; 0 = off (baked AO only). */
  readonly gtaoScale: 0 | 0.5 | 0.25;
  readonly volumetricScale: 0 | 0.25 | 0.5;
  readonly volumetricSteps: 0 | 12 | 24;
  readonly haloLightsMax: 0 | 8 | 12 | 16;
  readonly bloomMips: number;
  readonly msaaSamples: 0 | 2 | 4;
  readonly postBudgetMiB: number;
  readonly alphaToCoverage: boolean;
  readonly maxPointLights: number;
  readonly shadowedPointLights: 0 | 1 | 2;
  /** Maximum dirty cube faces rendered per frame, across the point-light pool. */
  readonly pointShadowFacesPerFrame: number;
  readonly renderScale: number;
  readonly ambientParticlesMax: number;
  readonly ambientDrawCallsMax: number;
  readonly ambientSoft: boolean;
  readonly ambientLit: boolean;
  readonly ambientDistanceM: number;
  readonly dofScale: 0 | 0.25 | 0.5;
  readonly dofTaps: 0 | 16 | 32 | 48;
  readonly exposureMeterScale: number;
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
      ssrScale: 0.5,
      ssrHizLevels: 5,
      ssrMaxIterations: 48,
      ssrRefineSteps: 4,
      gtaoScale: 0.5,
      volumetricScale: 0.5,
      volumetricSteps: 24,
      haloLightsMax: 16,
      bloomMips: 5,
      msaaSamples: 4,
      postBudgetMiB: 256,
      alphaToCoverage: true,
      maxPointLights: 32,
      shadowedPointLights: 2,
      pointShadowFacesPerFrame: 6,
      renderScale: 1,
      ambientParticlesMax: 65536,
      ambientDrawCallsMax: 8,
      ambientSoft: true,
      ambientLit: true,
      ambientDistanceM: 128,
      dofScale: 0.5,
      dofTaps: 48,
      exposureMeterScale: 1 / 16,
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
    }),
    high: Object.freeze({
      csmCascades: 3,
      csmMapSize: 2048,
      csmMaxFar: 180,
      shadowFilter: 'pcss',
      pomSteps: 8,
      pomShadowSteps: 6,
      cloudLayers: 2,
      ssrScale: 0.5,
      ssrHizLevels: 5,
      ssrMaxIterations: 28,
      ssrRefineSteps: 3,
      gtaoScale: 0.5,
      volumetricScale: 0.5,
      volumetricSteps: 24,
      haloLightsMax: 12,
      bloomMips: 3,
      msaaSamples: 4,
      postBudgetMiB: 160,
      alphaToCoverage: true,
      maxPointLights: 24,
      shadowedPointLights: 2,
      pointShadowFacesPerFrame: 3,
      renderScale: 1,
      ambientParticlesMax: 32768,
      ambientDrawCallsMax: 8,
      ambientSoft: true,
      ambientLit: true,
      ambientDistanceM: 96,
      dofScale: 0.5,
      dofTaps: 32,
      exposureMeterScale: 1 / 16,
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
    }),
    balanced: Object.freeze({
      csmCascades: 2,
      csmMapSize: 1024,
      csmMaxFar: 145,
      shadowFilter: 'pcf',
      pomSteps: 4,
      pomShadowSteps: 0,
      cloudLayers: 2,
      ssrScale: 0.25,
      ssrHizLevels: 3,
      ssrMaxIterations: 12,
      ssrRefineSteps: 2,
      gtaoScale: 0.25,
      volumetricScale: 0.25,
      volumetricSteps: 12,
      haloLightsMax: 8,
      bloomMips: 3,
      msaaSamples: 2,
      postBudgetMiB: 96,
      alphaToCoverage: true,
      maxPointLights: 16,
      shadowedPointLights: 1,
      pointShadowFacesPerFrame: 2,
      renderScale: 1,
      ambientParticlesMax: 16384,
      ambientDrawCallsMax: 8,
      ambientSoft: true,
      ambientLit: true,
      ambientDistanceM: 72,
      dofScale: 0.25,
      dofTaps: 16,
      exposureMeterScale: 1 / 32,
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
    }),
    mobile: Object.freeze({
      csmCascades: 1,
      csmMapSize: 1024,
      csmMaxFar: 96,
      shadowFilter: 'pcf',
      pomSteps: 0,
      pomShadowSteps: 0,
      cloudLayers: 1,
      ssrScale: 0,
      ssrHizLevels: 0,
      ssrMaxIterations: 0,
      ssrRefineSteps: 0,
      gtaoScale: 0,
      volumetricScale: 0,
      volumetricSteps: 0,
      haloLightsMax: 0,
      bloomMips: 2,
      msaaSamples: 0,
      postBudgetMiB: 48,
      alphaToCoverage: false,
      maxPointLights: 8,
      shadowedPointLights: 0,
      pointShadowFacesPerFrame: 0,
      renderScale: 0.75,
      ambientParticlesMax: 4096,
      ambientDrawCallsMax: 8,
      ambientSoft: false,
      ambientLit: false,
      ambientDistanceM: 48,
      dofScale: 0,
      dofTaps: 0,
      exposureMeterScale: 1 / 32,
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
    }),
  },
);

/** Linear RGB multiplier triple. */
export type LookRgb = readonly [number, number, number];
/** sRGB byte triple (0..255). */
export type LookRgb8 = readonly [number, number, number];

/** Diurnal stage a look describes; the other stages are derived from it. */
export const LOOK_ANCHOR_STAGES = WORLD_TIME_STAGES;
export type LookAnchorStage = WorldTimeStage;

/** A preset design resolved with a source's overrides: the one object every look reader reads. */
export interface ResolvedLook {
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
    readonly warmMix: number;
    readonly heightFalloff: number;
  };
  readonly clouds: { readonly altitude: number; readonly coverage: number };
  /** Optional low valley mist band; only sources declare it. */
  readonly valleyMist?: { readonly altitude: number; readonly density: number };
  readonly exposureEv: number;
  readonly grade: {
    readonly warmRgb: LookRgb8;
    readonly coolRgb: LookRgb8;
    readonly contrast: number;
    readonly saturation: number;
  };
  readonly bloom: { readonly threshold: number; readonly intensity: number };
  readonly blockLightRgb: LookRgb8;
  readonly nightEmissiveGain: number;
  readonly anchorStage: LookAnchorStage;
}

/** Engine-specific projection of the shared shadow and post budgets. */
export function urpQuality(tier: LookQualitySpec, splits: readonly number[]) {
  return {
    ...tier,
    splits,
    shadowDepthBias: 0.02,
    shadowNormalBias: 0.45,
    ssaoIntensity: tier.gtaoScale * 2,
    ssaoRadius: tier.gtaoScale,
    bloomScatter: 1 - 1 / tier.bloomMips,
    vignette: 0.18,
  };
}
