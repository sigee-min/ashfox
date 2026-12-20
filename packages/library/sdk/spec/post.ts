/**
 * Canonical versioned post-processing frame contract (Layer 1 spec SSOT).
 *
 * Defines buffer packing, precision, neutral clear values, projection
 * conventions, tier budgets (matching epic #3032), history invalidation, and
 * fail-closed validation across Three WebGL2, Godot 4, and Unity 6 URP.
 */
import type { LookQualityTier } from './look.ts';
import {
  DEFAULT_AUTO_EXPOSURE,
  LUMA_PYRAMID_SIZES,
  TEMPORAL_CAMERA_CONTRACT_VERSION,
  TEMPORAL_CAMERA_TIERS,
  adaptExposureEv,
  computeUnjitteredUvMotion,
  estimateTemporalCameraBytes,
  halton,
  jitterOffsetPx,
  shouldResetTemporalCamera,
  targetEvFromLogLuminance,
  validateAutoExposureConfig,
  type AutoExposureConfig,
  type ExposureMode,
  type TemporalCameraTierSpec,
} from './temporalCamera/index.ts';

export {
  DEFAULT_AUTO_EXPOSURE,
  LUMA_PYRAMID_SIZES,
  TEMPORAL_CAMERA_CONTRACT_VERSION,
  TEMPORAL_CAMERA_TIERS,
  adaptExposureEv,
  computeUnjitteredUvMotion,
  estimateTemporalCameraBytes,
  halton,
  jitterOffsetPx,
  shouldResetTemporalCamera,
  targetEvFromLogLuminance,
  validateAutoExposureConfig,
  type AutoExposureConfig,
  type ExposureMode,
  type TemporalCameraTierSpec,
};

/** Canonical default filmic grade response parameters (Layer 1 spec SSOT). */
export const DEFAULT_POST_FILM_GRADE = Object.freeze({
  saturation: 1.0,
  shadowFade: 0.65,
  highlightFade: 0.55,
});

/** Closed numeric bounds for look_preset film grade and wet mineral roughness controls. */
export const POST_FILM_GRADE_LIMITS = Object.freeze({
  saturation: Object.freeze([0, 2] as const),
  shadowFade: Object.freeze([0, 1] as const),
  highlightFade: Object.freeze([0, 1] as const),
  wetRoughnessFloor: Object.freeze([0, 1] as const),
});

export interface PostFilmGrade {
  readonly warmRgb: readonly [number, number, number];
  readonly coolRgb: readonly [number, number, number];
  readonly saturation: number;
  readonly shadowFade: number;
  readonly highlightFade: number;
  readonly wetRoughnessFloor: number;
}

export const POST_CONTRACT_VERSION = 1 as const;

export type PostDepthConvention = 'ndc-gl' | 'ndc-dx' | 'ndc-dx-reversed' | 'view-positive-m';
export type PostNormalSpace = 'view' | 'world';
export type PostBufferFormat = 'RGBA16F' | 'RG16F' | 'RGBA8' | 'D24S8';
export type PostDebugView =
  | 'final'
  | 'depth'
  | 'normal'
  | 'roughness'
  | 'puddle'
  | 'emissive'
  | 'gtao'
  | 'ssr'
  | 'bloom'
  | 'history'
  | 'velocity'
  | 'taa'
  | 'reactive';

export interface PostBufferSlotSpec {
  readonly format: PostBufferFormat;
  readonly bytesPerPixel: number;
  readonly scale: 'full' | 'half' | 'ssr';
  readonly colorSpace: 'linear' | 'non-color' | 'depth';
  readonly clear: readonly [number, number, number, number];
  readonly channels: string;
}

/** Canonical packed buffer layout and neutral clear values for Look C. */
export const POST_BUFFER_LAYOUT: Readonly<Record<string, PostBufferSlotSpec>> = Object.freeze({
  sceneColor: Object.freeze({
    format: 'RGBA16F',
    bytesPerPixel: 8,
    scale: 'full',
    colorSpace: 'linear',
    clear: Object.freeze([0, 0, 0, 0] as const),
    channels: 'rgb=linear HDR scene radiance, a=UI/scene alpha',
  }),
  sceneDepth: Object.freeze({
    format: 'D24S8',
    bytesPerPixel: 4,
    scale: 'full',
    colorSpace: 'depth',
    clear: Object.freeze([1, 0, 0, 0] as const),
    channels: 'hardware depth buffer',
  }),
  emissive: Object.freeze({
    format: 'RGBA16F',
    bytesPerPixel: 8,
    scale: 'half',
    colorSpace: 'linear',
    clear: Object.freeze([0, 0, 0, 0] as const),
    channels: 'rgb=linear HDR emissive radiance, a=emissive mask',
  }),
  depthNormal: Object.freeze({
    format: 'RGBA16F',
    bytesPerPixel: 8,
    scale: 'ssr',
    colorSpace: 'non-color',
    clear: Object.freeze([0, 0, 1, 0] as const),
    channels: 'rgb=normalized view normal, a=positive view-space depth (m; <=0 means miss/sky)',
  }),
  material: Object.freeze({
    format: 'RGBA8',
    bytesPerPixel: 4,
    scale: 'ssr',
    colorSpace: 'non-color',
    clear: Object.freeze([1, 0, 0, 1] as const),
    channels: 'r=perceptual roughness, g=puddle coverage, b=reflect mask, a=static AO/cavity',
  }),
  gtao: Object.freeze({
    format: 'RG16F',
    bytesPerPixel: 4,
    scale: 'ssr',
    colorSpace: 'non-color',
    clear: Object.freeze([1, 0, 0, 0] as const),
    channels: 'r=ambient visibility [0,1], g=linear view depth (m)',
  }),
  ssr: Object.freeze({
    format: 'RGBA16F',
    bytesPerPixel: 8,
    scale: 'ssr',
    colorSpace: 'linear',
    clear: Object.freeze([0, 0, 0, 0] as const),
    channels: 'rgb=reflected linear radiance, a=hit confidence [0,1]',
  }),
  history: Object.freeze({
    format: 'RGBA16F',
    bytesPerPixel: 8,
    scale: 'ssr',
    colorSpace: 'linear',
    clear: Object.freeze([0, 0, 0, 0] as const),
    channels: 'rgb=temporally clamped SSR radiance, a=history validity weight',
  }),
  velocity: Object.freeze({
    format: 'RGBA16F',
    bytesPerPixel: 8,
    scale: 'ssr',
    colorSpace: 'non-color',
    clear: Object.freeze([0, 0, 0, 0] as const),
    channels:
      'rg=curr-to-prev unjittered UV motion, b=reactive alpha/reflection weight, a=relief shift weight',
  }),
  taaHistory: Object.freeze({
    format: 'RGBA16F',
    bytesPerPixel: 8,
    scale: 'full',
    colorSpace: 'linear',
    clear: Object.freeze([0, 0, 0, 0] as const),
    channels: 'rgb=resolved scene-linear HDR radiance, a=positive view-space depth (m)',
  }),
  lumaMeter: Object.freeze({
    format: 'RG16F',
    bytesPerPixel: 4,
    scale: 'half',
    colorSpace: 'non-color',
    clear: Object.freeze([0, 0, 0, 0] as const),
    channels: 'r=weighted log-luminance sum, g=weight sum (fixed 64->16->4->1 reduction)',
  }),
  exposureState: Object.freeze({
    format: 'RGBA16F',
    bytesPerPixel: 8,
    scale: 'half',
    colorSpace: 'non-color',
    clear: Object.freeze([0, 0, 1, 1] as const),
    channels:
      'r=adapted EV, g=target EV, b=exposure multiplier, a=previous exposure multiplier (1x1)',
  }),
});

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
  readonly bloomThreshold: number;
  readonly bloomKnee: number;
  readonly bloomIntensity: number;
  readonly historyAlpha: number;
  readonly transientBudgetMb: number;
  readonly gpuBudgetMs: number;
  readonly toneMapOnlyOnMobile: boolean;
}

/** Per-tier Look C budgets matching epic #3032 at 1920x1080. */
export const POST_QUALITY_TIERS: Readonly<Record<LookQualityTier, PostTierSpec>> = Object.freeze({
  ultra: Object.freeze({
    enabled: true,
    ssrScale: 1,
    ssrSteps: 40,
    ssrMaxDistM: 180,
    gtaoDirections: 8,
    gtaoSteps: 4,
    gtaoRadiusM: 2.0,
    gtaoPower: 1.8,
    bloomMips: 7,
    bloomThreshold: 0.36,
    bloomKnee: 0.38,
    bloomIntensity: 0.88,
    historyAlpha: 0.08,
    transientBudgetMb: 160,
    gpuBudgetMs: 4,
    toneMapOnlyOnMobile: false,
  }),
  high: Object.freeze({
    enabled: true,
    ssrScale: 0.5,
    ssrSteps: 24,
    ssrMaxDistM: 120,
    gtaoDirections: 6,
    gtaoSteps: 3,
    gtaoRadiusM: 1.75,
    gtaoPower: 1.7,
    bloomMips: 6,
    bloomThreshold: 0.38,
    bloomKnee: 0.38,
    bloomIntensity: 0.82,
    historyAlpha: 0.1,
    transientBudgetMb: 96,
    gpuBudgetMs: 2.8,
    toneMapOnlyOnMobile: false,
  }),
  balanced: Object.freeze({
    enabled: true,
    ssrScale: 0.5,
    ssrSteps: 12,
    ssrMaxDistM: 72,
    gtaoDirections: 4,
    gtaoSteps: 2,
    gtaoRadiusM: 1.45,
    gtaoPower: 1.55,
    bloomMips: 5,
    bloomThreshold: 0.42,
    bloomKnee: 0.36,
    bloomIntensity: 0.72,
    historyAlpha: 0.12,
    transientBudgetMb: 64,
    gpuBudgetMs: 1.8,
    toneMapOnlyOnMobile: false,
  }),
  mobile: Object.freeze({
    enabled: false,
    ssrScale: 0,
    ssrSteps: 0,
    ssrMaxDistM: 0,
    gtaoDirections: 0,
    gtaoSteps: 0,
    gtaoRadiusM: 0,
    gtaoPower: 1,
    bloomMips: 0,
    bloomThreshold: 1,
    bloomKnee: 0.2,
    bloomIntensity: 0,
    historyAlpha: 0,
    transientBudgetMb: 0,
    gpuBudgetMs: 0.4,
    toneMapOnlyOnMobile: true,
  }),
});

export interface PostPassFlags {
  readonly gtao: boolean;
  readonly ssr: boolean;
  readonly bloom: boolean;
  readonly history: boolean;
  readonly agx: boolean;
  readonly taa: boolean;
  readonly autoExposure: boolean;
}

export const DEFAULT_POST_PASS_FLAGS: PostPassFlags = Object.freeze({
  gtao: true,
  ssr: true,
  bloom: true,
  history: true,
  agx: true,
  taa: true,
  autoExposure: false,
});

export interface PostFrameContractInput {
  readonly version?: number;
  readonly width: number;
  readonly height: number;
  readonly nearM: number;
  readonly farM: number;
  readonly exposureEv?: number;
  readonly linearColor?: boolean;
  readonly normalSpace?: PostNormalSpace;
  readonly depthConvention?: PostDepthConvention;
  readonly projection?: ArrayLike<number>;
  readonly invProjection?: ArrayLike<number>;
  readonly historyValid?: boolean;
  readonly formats?: Readonly<Record<string, PostBufferFormat>>;
}

export interface PostDiagnostic {
  readonly code: string;
  readonly field: string;
  readonly message: string;
}

export interface PostValidationResult {
  readonly ok: boolean;
  readonly diagnostics: readonly PostDiagnostic[];
}

export interface PostMaterialDefaults {
  readonly roughness: number;
  readonly puddleCoverage: number;
  readonly reflectMask: number;
  readonly ao: number;
  readonly normal: readonly [number, number, number];
  readonly emissive: readonly [number, number, number];
}

/** Neutral physical defaults applied when legacy buffers omit optional channels. */
export const POST_LEGACY_DEFAULTS: PostMaterialDefaults = Object.freeze({
  roughness: 1,
  puddleCoverage: 0,
  reflectMask: 0,
  ao: 1,
  normal: Object.freeze([0, 0, 1] as const),
  emissive: Object.freeze([0, 0, 0] as const),
});

export const POST_MAX_EXTENT = 8192;

const SUPPORTED_DEPTH: ReadonlySet<PostDepthConvention> = new Set([
  'ndc-gl',
  'ndc-dx',
  'ndc-dx-reversed',
  'view-positive-m',
]);

export const POST_PROJECTION_ERROR = 'Projection matrix must contain 16 finite floats';

export const isFiniteMatrix16 = (m: ArrayLike<number>): boolean => {
  if (m.length !== 16) return false;
  for (let i = 0; i < 16; i += 1) {
    if (!Number.isFinite(m[i])) return false;
  }
  return true;
};

/** Validates frame contract inputs fail-closed with explicit capability diagnostics. */
export const validatePostFrameInput = (input: PostFrameContractInput): PostValidationResult => {
  const diagnostics: PostDiagnostic[] = [];
  const push = (code: string, field: string, message: string): void => {
    diagnostics.push({ code, field, message });
  };
  if (input.version !== undefined && input.version !== POST_CONTRACT_VERSION) {
    push(
      'post.version',
      'version',
      `Unsupported post contract version ${String(input.version)}; expected ${POST_CONTRACT_VERSION}`,
    );
  }
  if (!Number.isInteger(input.width) || input.width <= 0 || input.width > POST_MAX_EXTENT) {
    push('post.extent', 'width', `Width must be an integer in [1, ${POST_MAX_EXTENT}]`);
  }
  if (!Number.isInteger(input.height) || input.height <= 0 || input.height > POST_MAX_EXTENT) {
    push('post.extent', 'height', `Height must be an integer in [1, ${POST_MAX_EXTENT}]`);
  }
  if (!Number.isFinite(input.nearM) || input.nearM <= 0) {
    push('post.depth', 'nearM', 'Near plane must be finite and > 0 metres');
  }
  if (!Number.isFinite(input.farM) || input.farM <= input.nearM) {
    push('post.depth', 'farM', 'Far plane must be finite and > nearM');
  }
  if (input.exposureEv !== undefined && !Number.isFinite(input.exposureEv)) {
    push('post.exposure', 'exposureEv', 'Exposure EV must be finite');
  }
  if (input.linearColor === false) {
    push('post.color_space', 'linearColor', 'Scene radiance buffer must be linear HDR');
  }
  if (input.normalSpace !== undefined && input.normalSpace !== 'view') {
    push('post.normal_space', 'normalSpace', 'Post normal buffer must be normalized view-space');
  }
  if (input.depthConvention !== undefined && !SUPPORTED_DEPTH.has(input.depthConvention)) {
    push(
      'post.depth_convention',
      'depthConvention',
      `Unsupported depth convention ${String(input.depthConvention)}`,
    );
  }
  if (input.projection !== undefined && !isFiniteMatrix16(input.projection)) {
    push('post.projection', 'projection', POST_PROJECTION_ERROR);
  }
  if (input.invProjection !== undefined && !isFiniteMatrix16(input.invProjection)) {
    push(
      'post.inv_projection',
      'invProjection',
      'Inverse projection matrix must contain 16 finite floats',
    );
  }
  if (input.formats) {
    for (const [slot, format] of Object.entries(input.formats)) {
      const expected = POST_BUFFER_LAYOUT[slot];
      if (!expected) {
        push('post.format', `formats.${slot}`, `Unknown post buffer slot '${slot}'`);
      } else if (expected.format !== format) {
        push(
          'post.format',
          `formats.${slot}`,
          `Slot '${slot}' requires ${expected.format}, got ${format}`,
        );
      }
    }
  }
  return { ok: diagnostics.length === 0, diagnostics };
};

/** Resolves missing legacy material attributes to documented neutral physical defaults. */
export const normalizePostMaterialInput = (
  input?: Partial<{
    roughness: number;
    puddleCoverage: number;
    reflectMask: number;
    ao: number;
  }>,
): { roughness: number; puddleCoverage: number; reflectMask: number; ao: number } => {
  const clamp01 = (v: number | undefined, fallback: number): number =>
    v !== undefined && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : fallback;
  return {
    roughness: clamp01(input?.roughness, POST_LEGACY_DEFAULTS.roughness),
    puddleCoverage: clamp01(input?.puddleCoverage, POST_LEGACY_DEFAULTS.puddleCoverage),
    reflectMask: clamp01(input?.reflectMask, POST_LEGACY_DEFAULTS.reflectMask),
    ao: clamp01(input?.ao, POST_LEGACY_DEFAULTS.ao),
  };
};

/** Linearizes a normalized device depth sample into positive view-space metres. */
export const linearizePostDepth = (
  ndcDepth: number,
  nearM: number,
  farM: number,
  convention: PostDepthConvention,
): number => {
  if (!Number.isFinite(ndcDepth) || !Number.isFinite(nearM) || !Number.isFinite(farM)) return 0;
  if (convention === 'view-positive-m') return Math.max(0, ndcDepth);
  if (convention === 'ndc-dx-reversed') {
    const z = Math.max(1e-6, Math.min(1, ndcDepth));
    return (nearM * farM) / (nearM + z * (farM - nearM));
  }
  const z = convention === 'ndc-gl' ? ndcDepth * 2 - 1 : ndcDepth;
  const denom =
    convention === 'ndc-gl' ? farM + nearM - z * (farM - nearM) : farM - z * (farM - nearM);
  if (Math.abs(denom) < 1e-6) return farM;
  return convention === 'ndc-gl' ? (2 * nearM * farM) / denom : (nearM * farM) / denom;
};

/** Returns true when temporal history must be discarded (resize, tier, world, cut, or invalid history). */
export const shouldResetPostHistory = (params: {
  readonly historyValid: boolean;
  readonly resized: boolean;
  readonly tierChanged: boolean;
  readonly cameraCut: boolean;
  readonly worldChanged?: boolean;
  readonly invalidHistory?: boolean;
}): boolean => shouldResetTemporalCamera(params);

/** Computes exact pooled transient GPU target bytes for a viewport and tier. */
export const estimatePostTransientBytes = (
  width: number,
  height: number,
  tier: LookQualityTier,
): number => {
  const spec = POST_QUALITY_TIERS[tier];
  if (!spec.enabled) return 0;
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const hw = Math.max(1, Math.floor(w * 0.5));
  const hh = Math.max(1, Math.floor(h * 0.5));
  const sw = Math.max(1, Math.floor(w * spec.ssrScale));
  const sh = Math.max(1, Math.floor(h * spec.ssrScale));

  let bytes =
    w * h * POST_BUFFER_LAYOUT.sceneColor!.bytesPerPixel +
    w * h * POST_BUFFER_LAYOUT.sceneDepth!.bytesPerPixel +
    hw * hh * POST_BUFFER_LAYOUT.emissive!.bytesPerPixel +
    sw * sh * POST_BUFFER_LAYOUT.depthNormal!.bytesPerPixel +
    sw * sh * POST_BUFFER_LAYOUT.material!.bytesPerPixel +
    sw * sh * POST_BUFFER_LAYOUT.gtao!.bytesPerPixel * 2 + // raw + filtered ping-pong
    sw * sh * POST_BUFFER_LAYOUT.ssr!.bytesPerPixel +
    sw * sh * POST_BUFFER_LAYOUT.history!.bytesPerPixel * 2; // read + write ping-pong

  let bw = hw;
  let bh = hh;
  for (let i = 0; i < spec.bloomMips; i += 1) {
    bytes += bw * bh * 8;
    bw = Math.max(1, Math.floor(bw * 0.5));
    bh = Math.max(1, Math.floor(bh * 0.5));
  }
  return bytes;
};
