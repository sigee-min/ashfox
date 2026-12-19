/**
 * Canonical Phase 2 temporal camera & auto-exposure contract (Layer 1 spec SSOT).
 *
 * Defines Halton (2,3) jitter sequences (8/16/32 by tier), asymmetric
 * frame-rate-independent auto-exposure metering & EV clamping, current-to-previous
 * unjittered UV motion vectors, history invalidation rules, and Phase 2 extra
 * resident memory budgets matching epic #3032.
 */
import type { LookQualityTier } from '../look.ts';

export const TEMPORAL_CAMERA_CONTRACT_VERSION = 1 as const;

export type ExposureMode = 'manual' | 'auto';

export interface AutoExposureConfig {
  readonly minEv: number;
  readonly maxEv: number;
  readonly keyValue: number;
  /** Speed (1/s) when adapting to a brighter scene (targetEv < currentEv). */
  readonly adaptBrightSpeed: number;
  /** Speed (1/s) when adapting to a darker scene (targetEv > currentEv). */
  readonly adaptDarkSpeed: number;
  readonly compensationEv: number;
  readonly minLuminance: number;
  readonly maxLuminance: number;
  readonly vignetteWeight: number;
}

export const DEFAULT_AUTO_EXPOSURE: AutoExposureConfig = Object.freeze({
  minEv: -4,
  maxEv: 4,
  keyValue: 0.18,
  adaptBrightSpeed: 1.8,
  adaptDarkSpeed: 0.6,
  compensationEv: 0,
  minLuminance: 1e-4,
  maxLuminance: 64,
  vignetteWeight: 0.35,
});

export interface TemporalCameraTierSpec {
  readonly enabled: boolean;
  readonly jitterFrames: number;
  readonly taaBaseAlpha: number;
  readonly reactiveAlphaFloor: number;
  readonly extraBudgetMb: number;
  readonly gpuBudgetMs: number;
}

/** Per-tier Phase 2 camera budgets matching epic #3032 (1080p reference). */
export const TEMPORAL_CAMERA_TIERS: Readonly<Record<LookQualityTier, TemporalCameraTierSpec>> =
  Object.freeze({
    ultra: Object.freeze({
      enabled: true,
      jitterFrames: 32,
      taaBaseAlpha: 0.05,
      reactiveAlphaFloor: 0.65,
      extraBudgetMb: 144,
      gpuBudgetMs: 1.0,
    }),
    high: Object.freeze({
      enabled: true,
      jitterFrames: 16,
      taaBaseAlpha: 0.08,
      reactiveAlphaFloor: 0.65,
      extraBudgetMb: 96,
      gpuBudgetMs: 0.8,
    }),
    balanced: Object.freeze({
      enabled: true,
      jitterFrames: 8,
      taaBaseAlpha: 0.125,
      reactiveAlphaFloor: 0.65,
      extraBudgetMb: 64,
      gpuBudgetMs: 0.6,
    }),
    mobile: Object.freeze({
      enabled: false,
      jitterFrames: 0,
      taaBaseAlpha: 1,
      reactiveAlphaFloor: 1,
      extraBudgetMb: 0,
      gpuBudgetMs: 0,
    }),
  });

/** Fixed GPU luminance reduction pyramid dimensions (64x64 -> 16x16 -> 4x4 -> 1x1). */
export const LUMA_PYRAMID_SIZES: readonly number[] = Object.freeze([64, 16, 4, 1]);

/** Radical inverse van der Corput / Halton sequence in (0, 1). */
export const halton = (index: number, base: number): number => {
  let result = 0;
  let f = 1 / base;
  let i = Math.max(1, Math.floor(index));
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
};

/** Deterministic Halton (2, 3) sub-pixel camera jitter in [-0.5, +0.5] px. */
export const jitterOffsetPx = (
  frameIndex: number,
  sequenceLength: number,
): readonly [number, number] => {
  if (!Number.isFinite(sequenceLength) || sequenceLength <= 0) return [0, 0];
  const n = Math.max(1, Math.floor(sequenceLength));
  const idx = (((Math.floor(frameIndex) % n) + n) % n) + 1;
  return [halton(idx, 2) - 0.5, halton(idx, 3) - 0.5];
};

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** Validates auto-exposure parameters fail-closed. */
export const validateAutoExposureConfig = (config: AutoExposureConfig): readonly string[] => {
  const errors: string[] = [];
  const checkFinite = (name: string, v: number): void => {
    if (!Number.isFinite(v)) errors.push(`exposure.${name}: must be finite`);
  };
  checkFinite('minEv', config.minEv);
  checkFinite('maxEv', config.maxEv);
  checkFinite('keyValue', config.keyValue);
  checkFinite('adaptBrightSpeed', config.adaptBrightSpeed);
  checkFinite('adaptDarkSpeed', config.adaptDarkSpeed);
  checkFinite('compensationEv', config.compensationEv);
  checkFinite('minLuminance', config.minLuminance);
  checkFinite('maxLuminance', config.maxLuminance);
  checkFinite('vignetteWeight', config.vignetteWeight);
  if (config.maxEv < config.minEv) errors.push('exposure.maxEv: must be >= minEv');
  if (config.keyValue <= 0) errors.push('exposure.keyValue: must be > 0');
  if (config.adaptBrightSpeed <= 0 || config.adaptDarkSpeed <= 0) {
    errors.push('exposure.adaptSpeed: must be > 0');
  }
  if (config.minLuminance <= 0 || config.maxLuminance <= config.minLuminance) {
    errors.push('exposure.luminance: requires 0 < minLuminance < maxLuminance');
  }
  if (config.vignetteWeight < 0 || config.vignetteWeight > 1) {
    errors.push('exposure.vignetteWeight: must be in [0, 1]');
  }
  return errors;
};

/** Computes clamped target exposure EV from average natural-log scene luminance. */
export const targetEvFromLogLuminance = (
  avgLogLum: number,
  config: AutoExposureConfig = DEFAULT_AUTO_EXPOSURE,
): number => {
  const clampedLog = clamp(
    Number.isFinite(avgLogLum) ? avgLogLum : Math.log(config.keyValue),
    Math.log(config.minLuminance),
    Math.log(config.maxLuminance),
  );
  const lum = Math.max(Math.exp(clampedLog), config.minLuminance);
  const rawEv = Math.log2(config.keyValue / lum) + config.compensationEv;
  return clamp(rawEv, config.minEv, config.maxEv);
};

/** Frame-rate-independent asymmetric exponential exposure adaptation. */
export const adaptExposureEv = (
  currentEv: number,
  targetEv: number,
  dtSeconds: number,
  config: AutoExposureConfig = DEFAULT_AUTO_EXPOSURE,
): number => {
  const dt = Math.max(0, Number.isFinite(dtSeconds) ? dtSeconds : 0);
  const cur = clamp(Number.isFinite(currentEv) ? currentEv : 0, config.minEv, config.maxEv);
  const tgt = clamp(Number.isFinite(targetEv) ? targetEv : cur, config.minEv, config.maxEv);
  const speed = tgt < cur ? config.adaptBrightSpeed : config.adaptDarkSpeed;
  const alpha = 1 - Math.exp(-speed * dt);
  return clamp(cur + (tgt - cur) * alpha, config.minEv, config.maxEv);
};

/** Current-to-previous unjittered UV motion vector from clip-space positions. */
export const computeUnjitteredUvMotion = (
  currClip: readonly [number, number, number, number],
  prevClip: readonly [number, number, number, number],
): readonly [number, number] => {
  const cw = Math.abs(currClip[3]) > 1e-6 ? currClip[3] : 1;
  const pw = Math.abs(prevClip[3]) > 1e-6 ? prevClip[3] : 1;
  const currNdcX = currClip[0] / cw;
  const currNdcY = currClip[1] / cw;
  const prevNdcX = prevClip[0] / pw;
  const prevNdcY = prevClip[1] / pw;
  return [(prevNdcX - currNdcX) * 0.5, (prevNdcY - currNdcY) * 0.5];
};

/** True whenever temporal history must be discarded and reset cleanly. */
export const shouldResetTemporalCamera = (params: {
  readonly historyValid: boolean;
  readonly resized: boolean;
  readonly tierChanged: boolean;
  readonly cameraCut: boolean;
  readonly worldChanged?: boolean;
  readonly invalidHistory?: boolean;
}): boolean =>
  !params.historyValid ||
  params.resized ||
  params.tierChanged ||
  params.cameraCut ||
  Boolean(params.worldChanged) ||
  Boolean(params.invalidHistory);

/** Computes exact Phase 2 extra resident GPU bytes for velocity, TAA history, and luminance metering. */
export const estimateTemporalCameraBytes = (
  width: number,
  height: number,
  tier: LookQualityTier,
  ssrScale: number,
): number => {
  const spec = TEMPORAL_CAMERA_TIERS[tier];
  if (!spec.enabled) return 0;
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const sw = Math.max(1, Math.floor(w * ssrScale));
  const sh = Math.max(1, Math.floor(h * ssrScale));

  const velocityBytes = sw * sh * 8; // RGBA16F attachment at ssrScale
  const taaHistoryBytes = w * h * 8 * 2; // RGBA16F full-res ping-pong (RGB=HDR, A=view depth)
  let lumaBytes = 0;
  for (const dim of LUMA_PYRAMID_SIZES) {
    lumaBytes += dim * dim * 4; // RG16F
  }
  const exposureStateBytes = 8 * 2; // 1x1 RGBA16F ping-pong
  return velocityBytes + taaHistoryBytes + lumaBytes + exposureStateBytes;
};
