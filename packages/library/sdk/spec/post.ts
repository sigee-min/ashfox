/**
 * Canonical versioned post-processing frame contract (Layer 1 spec SSOT).
 *
 * Defines buffer packing, precision, neutral clear values, projection
 * conventions, tier budgets (matching epic #3032), history invalidation, and
 * fail-closed validation across Three WebGL2 and Bevy 0.20.1.
 */
import type { LookQualityTier } from './look.ts';
import {
  DEFAULT_AUTO_EXPOSURE,
  LUMA_PYRAMID_SIZES,
  TEMPORAL_CAMERA_CONTRACT_VERSION,
  TEMPORAL_CAMERA_TIERS,
  adaptExposureEv,
  computeUnjitteredUvMotion,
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
  shadowFade: 0.0,
  highlightFade: 0.0,
  contrast: 1.0,
});

/** Bloom in exposed linear RGB. The soft knee starts at diffuse white.
 * Energy scales the filtered excess once, before the display transform. */
export const POST_BLOOM = Object.freeze({ onset: 1, knee: 0.25, energy: 0.65 });

/** Closed numeric bounds for look_preset film grade controls. */
export const POST_FILM_GRADE_LIMITS = Object.freeze({
  saturation: Object.freeze([0, 2] as const),
  shadowFade: Object.freeze([0, 1] as const),
  highlightFade: Object.freeze([0, 1] as const),
  contrast: Object.freeze([0.5, 2] as const),
});

export interface PostFilmGrade {
  readonly saturation: number;
  readonly shadowFade: number;
  readonly highlightFade: number;
  readonly contrast: number;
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

/** Neutral scalar defaults for G-buffer material uniforms. */
export const POST_MATERIAL_DEFAULTS = Object.freeze({
  roughness: 1,
  puddleCoverage: 0,
  reflectMask: 0,
  ao: 1,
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

// #3032 specifies MiB at 1080p. Preserve that floor and the same bytes per
// drawing-buffer pixel above it. DPR is already included in width and height.
const REFERENCE_PIXELS = 1920 * 1080;
const postColorBytes = {
  hdr: POST_BUFFER_LAYOUT.sceneColor!.bytesPerPixel,
  rg: POST_BUFFER_LAYOUT.gtao!.bytesPerPixel,
  id: POST_BUFFER_LAYOUT.material!.bytesPerPixel,
} as const;

export interface PostTargetDescriptor {
  slot:
    | 'scene'
    | 'sceneLit'
    | 'gbuffer'
    | 'prevDepthNormal'
    | 'currObjectId'
    | 'prevObjectId'
    | 'resolvedVelocity'
    | 'screenLightScratch'
    | 'lumaMips'
    | 'bloomDown'
    | 'bloomUp'
    | `${'taaHistory' | 'history' | 'screenLight' | 'gtao' | 'exposure'}${'A' | 'B'}`;
  w: number;
  h: number;
  colors: (keyof typeof postColorBytes)[];
  depth: boolean | 'taaHistoryA' | 'currObjectId';
  nearest: boolean;
}

/** Plan the pooled screen passes before allocating any renderer resources. */
export function planPostTargets(width: number, height: number, tier: LookQualityTier) {
  const spec = POST_QUALITY_TIERS[tier];
  const area = width * height;
  if (!Number.isSafeInteger(area) || area <= 0) throw new RangeError('Invalid post target area');
  const scale = Math.max(1, area / REFERENCE_PIXELS);
  const limit = (mb: number) => Math.floor(mb * 2 ** 20 * scale);
  const budgetBytes = limit(spec.transientBudgetMb);
  const temporalBudgetBytes = limit(TEMPORAL_CAMERA_TIERS[tier].extraBudgetMb);
  const targets: PostTargetDescriptor[] = [];
  let transientBytes = 0;
  let temporalBytes = 0;
  const sw = Math.max(1, Math.floor(width * spec.ssrScale));
  const sh = Math.max(1, Math.floor(height * spec.ssrScale));
  // Mobile has only the mandatory scene source, outside the disabled post pools.
  if (!spec.enabled) {
    targets.push({
      slot: 'scene',
      w: width,
      h: height,
      colors: ['hdr'],
      depth: true,
      nearest: false,
    });
    return { targets, memory: { transientBytes, temporalBytes, budgetBytes, temporalBudgetBytes } };
  }
  function add(
    slot: PostTargetDescriptor['slot'],
    history: boolean,
    w = sw,
    h = sh,
    colors: PostTargetDescriptor['colors'] = ['hdr'],
    depth: PostTargetDescriptor['depth'] = false,
    nearest = false,
  ) {
    targets.push({ slot, w, h, colors, depth, nearest });
    const bytes = w * h * colors.reduce((sum, f) => sum + postColorBytes[f], 0);
    if (history) temporalBytes += bytes;
    else transientBytes += bytes;
    // ID depth is only used during the ID draw. The two TAA colors share one
    // scene depth attachment, which never carries data between frames.
    if (depth === true) transientBytes += w * h * POST_BUFFER_LAYOUT.sceneDepth!.bytesPerPixel;
  }
  add('taaHistoryA', true, width, height, ['hdr'], true);
  add('taaHistoryB', true, width, height, ['hdr'], 'taaHistoryA');
  add('sceneLit', false, width, height);
  add('gbuffer', false, sw, sh, ['hdr', 'id', 'hdr', 'hdr'], true, true);
  add('prevDepthNormal', true, sw, sh, ['hdr'], false, true);
  add('currObjectId', true, sw, sh, ['id'], true, true);
  add('prevObjectId', true, sw, sh, ['id'], 'currObjectId', true);
  add('resolvedVelocity', false, sw, sh, ['hdr'], false, true);
  for (const slot of ['screenLightA', 'screenLightB', 'historyA', 'historyB'] as const)
    add(slot, true);
  add('screenLightScratch', false);
  for (const slot of ['gtaoA', 'gtaoB'] as const) add(slot, false, sw, sh, ['rg']);
  for (const dim of LUMA_PYRAMID_SIZES.slice(0, -1)) add('lumaMips', false, dim, dim, ['rg']);
  for (const slot of ['exposureA', 'exposureB'] as const)
    add(slot, true, 1, 1, ['hdr'], false, true);
  let w = width,
    h = height;
  for (let i = 0; i < spec.bloomMips; i++) {
    if (i > 0) add('bloomUp', false, w, h);
    w = Math.max(1, Math.floor(w / 2));
    h = Math.max(1, Math.floor(h / 2));
    add('bloomDown', false, w, h);
    if (w <= 4 || h <= 4) break;
  }
  if (
    !Number.isSafeInteger(transientBytes) ||
    !Number.isSafeInteger(temporalBytes) ||
    transientBytes > budgetBytes ||
    temporalBytes > temporalBudgetBytes
  )
    throw new RangeError('Post targets exceed the requested tier budget');
  return { targets, memory: { transientBytes, temporalBytes, budgetBytes, temporalBudgetBytes } };
}
