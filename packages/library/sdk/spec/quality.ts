/** Stock executable recipes. Resource layouts remain private to the voxel implementation. */
import {
  VOXEL_GI_ATLAS_COLS,
  VOXEL_GI_ATLAS_ROWS,
  VOXEL_RAY_CELL_COUNT,
  type VoxelGiTierConfig,
  type VoxelRayTierConfig,
} from './voxelGi/constants.ts';

export const STOCK_ART_TARGETS = Object.freeze({
  nonmetalAlbedoMin: 0.04,
  nonmetalAlbedoMax: 0.65,
  dryRoughnessMin: 0.78,
  dryRoughnessMax: 0.95,
  wetRoughnessMin: 0.04,
  clearAirMinM: 60,
  luminanceToleranceMin: 0.08,
  luminanceToleranceMax: 0.12,
  defaultLuminanceTolerance: 0.1,
});

export const QUALITY_NAMES = Object.freeze(['ultra', 'high', 'balanced', 'mobile'] as const);
export type LookQualityTier = (typeof QUALITY_NAMES)[number];

export interface QualityGroups {
  readonly look: LookQualityTier;
  readonly post: LookQualityTier;
  readonly gi: LookQualityTier;
  readonly sampling: LookQualityTier;
}
/** Explicit group selections win over the named base. */
export function resolveQuality(
  base: LookQualityTier,
  groups: Partial<QualityGroups> = {},
): QualityGroups {
  return {
    look: groups.look ?? base,
    post: groups.post ?? base,
    gi: groups.gi ?? base,
    sampling: groups.sampling ?? base,
  };
}
export interface BloomSettings {
  readonly onset: number;
  readonly knee: number;
  readonly energy: number;
}
export const POST_BLOOM: BloomSettings = Object.freeze({ onset: 1, knee: 0.25, energy: 0.65 });

const tierCfg = (
  propagationIterations: number,
  dirtyBricksPerFrame: number,
  bounces: number,
  coneSteps: number,
): VoxelGiTierConfig =>
  Object.freeze({
    enabled: propagationIterations > 0,
    propagationIterations,
    dirtyBricksPerFrame,
    maxBricks: 64,
    atlasCols: VOXEL_GI_ATLAS_COLS,
    atlasRows: VOXEL_GI_ATLAS_ROWS,
    bounces,
    coneSteps,
  });

const rayTierCfg = (
  maxSteps: number,
  maxReachM: number,
  giRays: number,
  areaShadowRays: number,
  indirectionBricks: readonly [number, number, number],
  poolBricks: readonly [number, number, number],
  dirtyBricksPerFrame: number,
): VoxelRayTierConfig => {
  const maxBricks = poolBricks[0] * poolBricks[1] * poolBricks[2];
  const indirBytes = indirectionBricks[0] * indirectionBricks[1] * indirectionBricks[2] * 4;
  const poolBytes = maxBricks * VOXEL_RAY_CELL_COUNT * 8;
  return Object.freeze({
    enabled: maxBricks > 0,
    maxSteps,
    maxReachM,
    giRays,
    areaShadowRays,
    indirectionBricks,
    poolBricks,
    maxBricks,
    residentBytes: indirBytes + poolBytes,
    dirtyBricksPerFrame,
  });
};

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

export interface PostTierSpec {
  readonly enabled: boolean;
  readonly ssrScale: number;
  readonly ssrSteps: number;
  readonly ssrMaxDistM: number;
  readonly gtaoDirections: number;
  readonly gtaoSteps: number;
  readonly gtaoRadiusM: number;
  readonly gtaoPower: number;
  readonly bloomMips: number;
  readonly historyAlpha: number;
  readonly transientBudgetMb: number;
  readonly gpuBudgetMs: number;
  readonly toneMapOnlyOnMobile: boolean;
}

export interface SunVisibilityTierSpec {
  readonly blockerTaps: number;
  readonly filterTaps: number;
  readonly shaftSteps: number;
  readonly shaftScale: number;
  readonly depthAtlasScale: number;
  readonly maxPenumbraTexels: number;
  readonly cloudLayers: 1 | 2 | 3;
}

export interface TemporalCameraTierSpec {
  readonly enabled: boolean;
  readonly jitterFrames: number;
  readonly taaBaseAlpha: number;
  readonly reactiveAlphaFloor: number;
  readonly extraBudgetMb: number;
  readonly gpuBudgetMs: number;
}

interface ScreenLightTierConfig {
  readonly directions: number;
  readonly steps: number;
  readonly radiusM: number;
  readonly contactRadiusM: number;
  readonly ssgiIntensity: number;
  readonly contactStrength: number;
  readonly historyAlpha: number;
}

export interface StockRecipe extends LookQualitySpec {
  readonly screen: ScreenLightTierConfig;
  readonly reach: number;
  readonly residentMb: number;
  readonly clouds: { readonly viewSteps: number; readonly lightSteps: number };
  readonly sun: SunVisibilityTierSpec;
  readonly native: {
    readonly bloomSize: number;
    readonly occlusion: 'Low' | 'Medium' | 'High' | 'Ultra';
    readonly reconstruction: 'Medium' | 'High' | 'Ultra';
  };
  readonly post: PostTierSpec;
  readonly sampling: TemporalCameraTierSpec;
  readonly gi: VoxelGiTierConfig;
  readonly rays: VoxelRayTierConfig;
}
export const STOCK_QUALITY: Readonly<Record<LookQualityTier, StockRecipe>> = Object.freeze({
  ultra: Object.freeze({
    reach: 10,
    residentMb: 256,
    screen: Object.freeze({
      directions: 8,
      steps: 6,
      radiusM: 3.8,
      contactRadiusM: 0.6,
      ssgiIntensity: 0.85,
      contactStrength: 0.78,
      historyAlpha: 0.14,
    }),
    native: Object.freeze({ bloomSize: 2048, occlusion: 'Ultra', reconstruction: 'Ultra' }),
    clouds: Object.freeze({ viewSteps: 128, lightSteps: 4 }),
    sun: Object.freeze({
      blockerTaps: 12,
      filterTaps: 16,
      shaftSteps: 12,
      shaftScale: 0.25,
      depthAtlasScale: 0.25,
      maxPenumbraTexels: 12,
      cloudLayers: 3,
    }),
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
    post: Object.freeze({
      enabled: true,
      ssrScale: 1,
      ssrSteps: 40,
      ssrMaxDistM: 180,
      gtaoDirections: 8,
      gtaoSteps: 4,
      gtaoRadiusM: 2.0,
      gtaoPower: 1.8,
      bloomMips: 7,
      historyAlpha: 0.08,
      transientBudgetMb: 160,
      gpuBudgetMs: 4,
      toneMapOnlyOnMobile: false,
    }),
    sampling: Object.freeze({
      enabled: true,
      jitterFrames: 32,
      taaBaseAlpha: 0.05,
      reactiveAlphaFloor: 0.65,
      extraBudgetMb: 144,
      gpuBudgetMs: 1.0,
    }),
    gi: tierCfg(4, 16, 3, 16),
    rays: rayTierCfg(96, 80, 6, 6, [32, 16, 32], [16, 16, 16], 64),
  }),
  high: Object.freeze({
    reach: 8,
    residentMb: 192,
    screen: Object.freeze({
      directions: 6,
      steps: 4,
      radiusM: 3.2,
      contactRadiusM: 0.52,
      ssgiIntensity: 0.75,
      contactStrength: 0.72,
      historyAlpha: 0.16,
    }),
    native: Object.freeze({ bloomSize: 1024, occlusion: 'High', reconstruction: 'High' }),
    clouds: Object.freeze({ viewSteps: 96, lightSteps: 4 }),
    sun: Object.freeze({
      blockerTaps: 8,
      filterTaps: 12,
      shaftSteps: 8,
      shaftScale: 0.25,
      depthAtlasScale: 0.25,
      maxPenumbraTexels: 8,
      cloudLayers: 2,
    }),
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
    post: Object.freeze({
      enabled: true,
      ssrScale: 0.5,
      ssrSteps: 24,
      ssrMaxDistM: 120,
      gtaoDirections: 6,
      gtaoSteps: 3,
      gtaoRadiusM: 1.75,
      gtaoPower: 1.7,
      bloomMips: 6,
      historyAlpha: 0.1,
      transientBudgetMb: 96,
      gpuBudgetMs: 2.8,
      toneMapOnlyOnMobile: false,
    }),
    sampling: Object.freeze({
      enabled: true,
      jitterFrames: 16,
      taaBaseAlpha: 0.08,
      reactiveAlphaFloor: 0.65,
      extraBudgetMb: 96,
      gpuBudgetMs: 0.8,
    }),
    gi: tierCfg(3, 8, 2, 12),
    rays: rayTierCfg(64, 56, 4, 4, [32, 12, 32], [16, 9, 16], 32),
  }),
  balanced: Object.freeze({
    reach: 6,
    residentMb: 128,
    screen: Object.freeze({
      directions: 4,
      steps: 3,
      radiusM: 2.4,
      contactRadiusM: 0.42,
      ssgiIntensity: 0.62,
      contactStrength: 0.6,
      historyAlpha: 0.2,
    }),
    native: Object.freeze({ bloomSize: 512, occlusion: 'Medium', reconstruction: 'High' }),
    clouds: Object.freeze({ viewSteps: 72, lightSteps: 4 }),
    sun: Object.freeze({
      blockerTaps: 4,
      filterTaps: 8,
      shaftSteps: 6,
      shaftScale: 0.25,
      depthAtlasScale: 0.25,
      maxPenumbraTexels: 6,
      cloudLayers: 2,
    }),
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
    post: Object.freeze({
      enabled: true,
      ssrScale: 0.5,
      ssrSteps: 12,
      ssrMaxDistM: 72,
      gtaoDirections: 4,
      gtaoSteps: 2,
      gtaoRadiusM: 1.45,
      gtaoPower: 1.55,
      bloomMips: 5,
      historyAlpha: 0.12,
      transientBudgetMb: 64,
      gpuBudgetMs: 1.8,
      toneMapOnlyOnMobile: false,
    }),
    sampling: Object.freeze({
      enabled: true,
      jitterFrames: 8,
      taaBaseAlpha: 0.125,
      reactiveAlphaFloor: 0.65,
      extraBudgetMb: 64,
      gpuBudgetMs: 0.6,
    }),
    gi: tierCfg(2, 4, 1, 8),
    rays: rayTierCfg(32, 28, 2, 2, [16, 8, 16], [16, 4, 8], 16),
  }),
  mobile: Object.freeze({
    reach: 4,
    residentMb: 64,
    screen: Object.freeze({
      directions: 0,
      steps: 0,
      radiusM: 0,
      contactRadiusM: 0,
      ssgiIntensity: 0,
      contactStrength: 0,
      historyAlpha: 1,
    }),
    native: Object.freeze({ bloomSize: 256, occlusion: 'Low', reconstruction: 'Medium' }),
    clouds: Object.freeze({ viewSteps: 48, lightSteps: 3 }),
    sun: Object.freeze({
      blockerTaps: 0,
      filterTaps: 0,
      shaftSteps: 0,
      shaftScale: 0,
      depthAtlasScale: 0,
      maxPenumbraTexels: 0,
      cloudLayers: 1,
    }),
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
    post: Object.freeze({
      enabled: false,
      ssrScale: 0,
      ssrSteps: 0,
      ssrMaxDistM: 0,
      gtaoDirections: 0,
      gtaoSteps: 0,
      gtaoRadiusM: 0,
      gtaoPower: 1,
      bloomMips: 0,
      historyAlpha: 0,
      transientBudgetMb: 0,
      gpuBudgetMs: 0.4,
      toneMapOnlyOnMobile: true,
    }),
    sampling: Object.freeze({
      enabled: false,
      jitterFrames: 0,
      taaBaseAlpha: 1,
      reactiveAlphaFloor: 1,
      extraBudgetMb: 0,
      gpuBudgetMs: 0,
    }),
    gi: tierCfg(0, 0, 0, 0),
    rays: rayTierCfg(0, 0, 0, 0, [0, 0, 0], [0, 0, 0], 0),
  }),
});
