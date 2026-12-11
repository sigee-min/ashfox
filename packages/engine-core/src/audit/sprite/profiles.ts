import { auditSubmetric, ramp } from '@ashfox/internal-contracts';
import type { SpriteNineSlice, SpriteProfile } from '../../project/sprite/contract';
import {
  canonicalRgbaBackingBuffer,
  type CanonicalTextureRaster,
} from '../../textures/textureRecipe/raster';
import type { AuditSubmetric } from '../contract';
import type { SpriteAuditInput } from './contract';
import { nonTileEdgeDefinitionScore } from './metrics';
import { analyzeSpriteRaster, colorDist, type SpriteRasterStats } from './stats';

export type ProfileStats<P extends SpriteProfile> = Extract<
  SpriteAuditRasterStats,
  { readonly profile: P }
>;

interface NineSliceCenterStats {
  readonly valid: boolean;
  readonly stretchInvariant: boolean;
  readonly maxDelta: number;
  readonly uniformity: number;
}

type ProfileRasterEvidence =
  | { readonly profile: 'tile'; readonly wrapSeamJump: number }
  | { readonly profile: 'crosshair'; readonly symmetryScore: number }
  | { readonly profile: 'hud_bar'; readonly frameFillSeparation: number }
  | {
      readonly profile: 'ui_9slice';
      readonly frameFillSeparation: number;
      readonly nineSliceCenter: NineSliceCenterStats;
    }
  | { readonly profile: 'item' | 'icon' | 'decal' };

export type SpriteAuditRasterStats = SpriteRasterStats & ProfileRasterEvidence;

const computeWrapSeamJump = (rgba: Uint8Array, w: number, h: number): number => {
  let internalSum = 0;
  let internalCount = 0;
  for (let y = 0; y < h - 1; y += 1) {
    for (let x = 0; x < w - 1; x += 1) {
      const i = y * w + x;
      internalSum += colorDist(rgba, i, i + 1) + colorDist(rgba, i, i + w);
      internalCount += 2;
    }
  }
  let seamSum = 0;
  let seamCount = 0;
  for (let x = 0; x < w; x += 1) {
    seamSum += colorDist(rgba, x, (h - 1) * w + x);
    seamCount += 1;
  }
  for (let y = 0; y < h; y += 1) {
    seamSum += colorDist(rgba, y * w, y * w + w - 1);
    seamCount += 1;
  }
  const meanInternal = internalCount > 0 ? internalSum / internalCount : 0;
  const meanSeam = seamCount > 0 ? seamSum / seamCount : 0;
  return Math.max(0, meanSeam - meanInternal * 1.15);
};

const axisMatches = (rgba: Uint8Array, i: number, m: number): number => {
  const a0 = rgba[i * 4 + 3]! >= 64;
  const a1 = rgba[m * 4 + 3]! >= 64;
  return a0 === a1 && colorDist(rgba, i, m) < 0.22 ? 1 : 0;
};

const computeSymmetryScore = (rgba: Uint8Array, w: number, h: number): number => {
  let pairs = 0;
  let matches = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      const mx = y * w + (w - 1 - x);
      const my = (h - 1 - y) * w + x;
      if (rgba[i * 4 + 3]! < 64 && rgba[mx * 4 + 3]! < 64 && rgba[my * 4 + 3]! < 64) continue;
      pairs += 2;
      matches += axisMatches(rgba, i, mx) + axisMatches(rgba, i, my);
    }
  }
  return pairs > 0 ? matches / pairs : 0;
};

const borderMeanRgb = (
  rgba: Uint8Array,
  w: number,
  bounds: readonly [number, number, number, number],
  band: number,
): readonly [number, number, number] | null => {
  const [bx0, by0, bx1, by1] = bounds;
  let frameCount = 0;
  let fR = 0;
  let fG = 0;
  let fB = 0;
  for (let y = by0; y < by1; y += 1) {
    for (let x = bx0; x < bx1; x += 1) {
      const onBorder = x - bx0 < band || bx1 - 1 - x < band || y - by0 < band || by1 - 1 - y < band;
      const o = (y * w + x) * 4;
      if (!onBorder || rgba[o + 3]! < 160) continue;
      frameCount += 1;
      fR += rgba[o]!;
      fG += rgba[o + 1]!;
      fB += rgba[o + 2]!;
    }
  }
  return frameCount > 0 ? [fR / frameCount, fG / frameCount, fB / frameCount] : null;
};

const computeFrameFillSeparation = (
  rgba: Uint8Array,
  w: number,
  bounds: readonly [number, number, number, number],
): number => {
  const [bx0, by0, bx1, by1] = bounds;
  const bw = bx1 - bx0;
  const bh = by1 - by0;
  if (bw < 6 || bh < 6) return 0;
  const band = Math.max(2, Math.round(Math.min(bw, bh) * 0.1));
  const mean = borderMeanRgb(rgba, w, bounds, band);
  if (!mean) return 0;
  const [mr, mg, mb] = mean;
  let innerCount = 0;
  let diffSum = 0;
  for (let y = by0 + band; y < by1 - band; y += 1) {
    for (let x = bx0 + band; x < bx1 - band; x += 1) {
      const o = (y * w + x) * 4;
      if (rgba[o + 3]! < 160) continue;
      innerCount += 1;
      diffSum += Math.hypot(rgba[o]! - mr, rgba[o + 1]! - mg, rgba[o + 2]! - mb) / 441.67;
    }
  }
  return innerCount > 0 ? diffSum / innerCount : 0;
};

export const STRETCH_DRIFT_LIMIT = 0.08;
export const STRETCH_CENTER_FILL_MIN = 0.8;

/**
 * Each stretch line is compared to its mean byte-space premultiplied RGB and alpha.
 * Take the maximum of normalized mean-channel RGB drift and normalized alpha
 * drift, so opacity differences cannot be diluted by color. All texels count:
 * transparent texels have no visible RGB, but their alpha must still agree
 * with their neighbors. Opaque lines retain the original RGB normalization.
 */
const lineStretchDrift = (
  rgba: Uint8Array,
  start: number,
  stride: number,
  count: number,
): number => {
  if (count <= 1) return 0;
  const end = start + stride * count;
  let rSum = 0;
  let gSum = 0;
  let bSum = 0;
  let aSum = 0;
  for (let idx = start; idx < end; idx += stride) {
    const a = rgba[idx + 3]!;
    rSum += rgba[idx]! * a;
    gSum += rgba[idx + 1]! * a;
    bSum += rgba[idx + 2]! * a;
    aSum += a;
  }
  // Keep the mean-deviation numerator integral until the final normalization
  // so equality at the inclusive drift limit isn't lost to rounding the mean.
  const alphaScale = 255 * count;
  const rgbScale = 3 * 255 * alphaScale;
  let maxDelta = 0;
  for (let idx = start; idx < end; idx += stride) {
    const scaledAlpha = rgba[idx + 3]! * count;
    const rgbDrift =
      (Math.abs(rgba[idx]! * scaledAlpha - rSum) +
        Math.abs(rgba[idx + 1]! * scaledAlpha - gSum) +
        Math.abs(rgba[idx + 2]! * scaledAlpha - bSum)) /
      rgbScale;
    const alphaDrift = Math.abs(scaledAlpha - aSum) / alphaScale;
    maxDelta = Math.max(maxDelta, rgbDrift, alphaDrift);
  }
  return maxDelta;
};

const spanStretchDrift = (
  rgba: Uint8Array,
  w: number,
  x0: number,
  x1: number,
  y0: number,
  y1: number,
  alongX: boolean,
): number => {
  let maxDelta = 0;
  const outerMax = alongX ? y1 : x1;
  const outerMin = alongX ? y0 : x0;
  const innerMax = alongX ? x1 : y1;
  const innerMin = alongX ? x0 : y0;
  const stride = alongX ? 4 : w * 4;
  for (let o = outerMin; o < outerMax; o += 1) {
    const start = (alongX ? o * w + innerMin : innerMin * w + o) * 4;
    maxDelta = Math.max(maxDelta, lineStretchDrift(rgba, start, stride, innerMax - innerMin));
  }
  return maxDelta;
};

const computeNineSliceCenterStats = (
  rgba: Uint8Array,
  w: number,
  h: number,
  s: SpriteNineSlice | undefined,
): NineSliceCenterStats => {
  if (!s) return { valid: false, stretchInvariant: false, maxDelta: 1, uniformity: 0 };
  if (s.left + s.right >= w || s.top + s.bottom >= h) {
    return { valid: false, stretchInvariant: false, maxDelta: 1, uniformity: 0 };
  }
  let total = 0;
  let filled = 0;
  for (let y = s.top; y < h - s.bottom; y += 1) {
    for (let x = s.left; x < w - s.right; x += 1) {
      total += 1;
      if (rgba[(y * w + x) * 4 + 3] !== 0) filled += 1;
    }
  }
  // Keep the independent 80% nontransparent center fill requirement. Measure
  // both stretch axes in the center, but only the longitudinal axis per edge.
  const fillOk = filled / Math.max(1, total) >= STRETCH_CENTER_FILL_MIN;
  const topVar = spanStretchDrift(rgba, w, s.left, w - s.right, 0, s.top, true);
  const botVar = spanStretchDrift(rgba, w, s.left, w - s.right, h - s.bottom, h, true);
  const leftVar = spanStretchDrift(rgba, w, 0, s.left, s.top, h - s.bottom, false);
  const rightVar = spanStretchDrift(rgba, w, w - s.right, w, s.top, h - s.bottom, false);
  const centerVarX = spanStretchDrift(rgba, w, s.left, w - s.right, s.top, h - s.bottom, true);
  const centerVarY = spanStretchDrift(rgba, w, s.left, w - s.right, s.top, h - s.bottom, false);
  const maxDelta = Math.max(topVar, botVar, leftVar, rightVar, centerVarX, centerVarY);
  // Normalized drift tolerance remains 8%; the score ramps from 2% to 14%.
  const stretchInvariant = fillOk && maxDelta <= STRETCH_DRIFT_LIMIT;
  const uniformity = fillOk ? 1 - ramp(maxDelta, 0.02, 0.14) : 0;
  return { valid: fillOk && uniformity >= 0.45, stretchInvariant, maxDelta, uniformity };
};

const measureProfile = (
  profile: SpriteProfile,
  rgba: Uint8Array,
  w: number,
  h: number,
  bounds: SpriteRasterStats['bounds'],
  nineSlice: SpriteNineSlice | undefined,
): ProfileRasterEvidence => {
  switch (profile) {
    case 'tile':
      return { profile, wrapSeamJump: computeWrapSeamJump(rgba, w, h) };
    case 'crosshair':
      return { profile, symmetryScore: computeSymmetryScore(rgba, w, h) };
    case 'hud_bar':
      return { profile, frameFillSeparation: computeFrameFillSeparation(rgba, w, bounds) };
    case 'ui_9slice':
      return {
        profile,
        frameFillSeparation: computeFrameFillSeparation(rgba, w, bounds),
        nineSliceCenter: computeNineSliceCenterStats(rgba, w, h, nineSlice),
      };
    default:
      return { profile };
  }
};

/** Collect immutable evidence once, for the effective profile only. */
export const analyzeSpriteAuditRaster = (
  raster: CanonicalTextureRaster,
  profile: SpriteProfile,
  nineSlice?: SpriteNineSlice,
): SpriteAuditRasterStats => {
  const { width, height } = raster;
  const rgba = canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy();
  const shared = analyzeSpriteRaster(rgba, width, height);
  return {
    ...shared,
    ...measureProfile(profile, rgba, width, height, shared.bounds, nineSlice),
  };
};

/** Bind remediation to the exact metric that supplies its score and diagnostic. */
export interface SpriteMetricSpec {
  readonly metric: AuditSubmetric;
  readonly fix: string;
}

export const spriteMetric = (
  fix: string,
  ...args: Parameters<typeof auditSubmetric>
): SpriteMetricSpec => ({ metric: auditSubmetric(...args), fix });

const coverageBounds = (profile: SpriteProfile): readonly [number, number] => {
  if (profile === 'tile') return [0.99, 1.0];
  if (profile === 'ui_9slice') return [0.4, 1.0];
  if (profile === 'crosshair') return [0.03, 0.65];
  if (profile === 'decal') return [0.06, 0.92];
  return [0.14, 0.96];
};

export const isCoverageValid = (profile: SpriteProfile, ratio: number): boolean => {
  const [min, max] = coverageBounds(profile);
  return ratio >= min && ratio <= max;
};

const uiNineSliceMetrics = (
  sprite: Pick<SpriteAuditInput, 'telemetry'>,
  s: ProfileStats<'ui_9slice'>,
): readonly SpriteMetricSpec[] => {
  const ns = s.nineSliceCenter;
  return [
    spriteMetric(
      'Increase panel fill coverage while keeping nine-slice margins inside the canvas.',
      'sprite.coverage',
      'Panel Fill Mass',
      ramp(s.opaqueRatio, 0.4, 0.72),
      12,
      s.opaqueRatio,
      0.85,
      `opaque=${(s.opaqueRatio * 100).toFixed(0)}%`,
    ),
    spriteMetric(
      'Keep each stretch span uniform in color and opacity; confine ornaments to corner slice boxes.',
      'sprite.balance',
      'Nine-Slice Stretch Invariance',
      ns.uniformity,
      11,
      ns.uniformity,
      0.9,
      `uniformity=${ns.uniformity.toFixed(2)}`,
    ),
    spriteMetric(
      'Separate the panel frame from fill with clear value/hue contrast and define the rim with a clean outline.',
      'sprite.definition',
      'Frame & Rim Definition',
      Math.max(
        nonTileEdgeDefinitionScore(sprite.telemetry, s),
        ramp(s.frameFillSeparation, 0.08, 0.25),
      ),
      12,
      s.frameFillSeparation,
      0.2,
      `frameSep=${s.frameFillSeparation.toFixed(2)}`,
    ),
  ];
};

const crosshairMetrics = (
  sprite: Pick<SpriteAuditInput, 'telemetry'>,
  s: ProfileStats<'crosshair'>,
): readonly SpriteMetricSpec[] => [
  spriteMetric(
    'Adjust reticle arm width and length for a readable footprint without filling the canvas.',
    'sprite.coverage',
    'Reticle Mass',
    ramp(s.opaqueRatio, 0.03, 0.12) * (1 - 0.5 * ramp(s.opaqueRatio, 0.45, 0.7)),
    12,
    s.opaqueRatio,
    0.18,
    `opaque=${(s.opaqueRatio * 100).toFixed(0)}%`,
  ),
  spriteMetric(
    'Mirror reticle arms around the canvas center.',
    'sprite.balance',
    'Centered Symmetry',
    s.symmetryScore * (1 - ramp(s.centerOffset, 0.05, 0.25)),
    11,
    s.symmetryScore,
    1.0,
    `sym=${s.symmetryScore.toFixed(2)}`,
  ),
  spriteMetric(
    'Increase reticle contrast with a bright core or define the rim with a clean outline.',
    'sprite.definition',
    'Reticle Contrast & Rim',
    Math.max(nonTileEdgeDefinitionScore(sprite.telemetry, s), ramp(s.lumRange, 0.22, 0.55)),
    12,
    sprite.telemetry.outlinePixels,
    12,
    `outline=${sprite.telemetry.outlinePixels}px`,
  ),
];

const hudBarMetrics = (
  sprite: Pick<SpriteAuditInput, 'telemetry'>,
  s: ProfileStats<'hud_bar'>,
): readonly SpriteMetricSpec[] => [
  spriteMetric(
    'Adjust bar footprint to occupy enough canvas without crowding its edges.',
    'sprite.coverage',
    'Bar Footprint',
    ramp(s.opaqueRatio, 0.16, 0.4) * (1 - 0.4 * ramp(s.opaqueRatio, 0.82, 0.98)),
    12,
    s.opaqueRatio,
    0.55,
    `opaque=${(s.opaqueRatio * 100).toFixed(0)}%`,
  ),
  spriteMetric(
    'Separate frame and fill with clear value/hue contrast; keep the bar centered.',
    'sprite.balance',
    'Frame/Fill Separation',
    ramp(s.frameFillSeparation, 0.08, 0.22) * (1 - ramp(s.centerOffset, 0.25, 0.75)),
    11,
    s.frameFillSeparation,
    0.25,
    `sep=${s.frameFillSeparation.toFixed(2)}`,
  ),
  spriteMetric(
    'Use a readable bevel or outline to define bar edges.',
    'sprite.definition',
    'Bevel & Outline Read',
    nonTileEdgeDefinitionScore(sprite.telemetry, s),
    12,
    sprite.telemetry.outlinePixels,
    12,
    `outline=${sprite.telemetry.outlinePixels}px`,
  ),
];

const decalMetrics = (s: SpriteRasterStats): readonly SpriteMetricSpec[] => {
  const softRatio = s.softAlphaCount / Math.max(1, s.opaqueCount);
  return [
    spriteMetric(
      'Adjust decal footprint to occupy enough canvas while retaining transparent space around edges.',
      'sprite.coverage',
      'Decal Footprint',
      ramp(s.opaqueRatio, 0.08, 0.25) * (1 - 0.4 * ramp(s.opaqueRatio, 0.72, 0.92)),
      12,
      s.opaqueRatio,
      0.42,
      `opaque=${(s.opaqueRatio * 100).toFixed(0)}%`,
    ),
    spriteMetric(
      'Keep decal centered and leave at least one transparent pixel at the canvas border.',
      'sprite.balance',
      'Zero-Clip Centering',
      (s.borderAlphaCount === 0 ? 1 : 0) * (1 - ramp(s.centerOffset, 0.25, 0.75)),
      11,
      s.borderAlphaCount,
      0,
      `borderClip=${s.borderAlphaCount}`,
    ),
    spriteMetric(
      'Use 8-bit soft alpha falloff by feathering decal edges.',
      'sprite.definition',
      '8-Bit Soft Alpha Falloff',
      ramp(softRatio, 0.05, 0.35),
      12,
      softRatio,
      0.3,
      `soft=${(softRatio * 100).toFixed(0)}%`,
    ),
  ];
};

export const specialSilhouetteMetrics = (
  sprite: Pick<SpriteAuditInput, 'telemetry'>,
  s: SpriteAuditRasterStats,
): readonly SpriteMetricSpec[] | null => {
  if (s.profile === 'ui_9slice') return uiNineSliceMetrics(sprite, s);
  if (s.profile === 'crosshair') return crosshairMetrics(sprite, s);
  if (s.profile === 'hud_bar') return hudBarMetrics(sprite, s);
  if (s.profile === 'decal') return decalMetrics(s);
  return null;
};
