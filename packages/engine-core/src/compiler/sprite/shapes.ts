import { withClipField, type SdfSample } from '../../textures/shape/sdf';
import { badgeHalfExtents } from '../../textures/shape/sdfBadge';
import {
  beginClipLayer,
  SDF_EDGE_BAND,
  type SpritePixelEvidence,
  type TelemetryDraft,
} from './contract';
import { clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import {
  MAX_PART_SCALE,
  type MirrorMode,
  type Point,
  type SpriteClip,
  type SpriteGrain,
  type SpriteMask,
  type SpriteShade,
} from '../../project/sprite/contract';
import type { ShapeSpec } from '../../textures/shape/contract';
import {
  RgbTriple,
  RampLut,
  PreparedPattern,
  PreparedShadeLight,
  OutlineCanvasView,
} from './pixel';

// --- Stage painting and SDF geometry rasterization ---

type DirtyBounds = readonly [number, number, number, number];
export type Stage = 'silhouette' | 'shade' | 'grain' | 'final';

export const EMPTY_BOUNDS: DirtyBounds = [0, 0, 0, 0];
const COVERAGE_SLOPE = 4;
const RETAINED_SDF_CUTOFF = 0.5 / COVERAGE_SLOPE;
const GRADIENT_PROBE_OFFSET = 0.5;
const CLIP_FIELD_MARGIN = Math.ceil(GRADIENT_PROBE_OFFSET * MAX_PART_SCALE) + 1;
export const FLAT_SHADE: SpriteShade = { form: 'flat' };
export const COVERED_BIT = 1;
export const SHADE_BIT = 2;
export const GRAIN_BIT = 4;

export interface RasterizedSdf {
  readonly width: number;
  readonly height: number;
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  readonly spineValid: Uint8Array | null;
  readonly spineT: Float32Array | null;
  readonly spinePerp: Float32Array | null;
  readonly bounds: DirtyBounds;
}

interface SdfScratchState {
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  spineValid: Uint8Array | null;
  spineT: Float32Array | null;
  spinePerp: Float32Array | null;
  sdfDirty: DirtyBounds;
  coverageDirty: DirtyBounds;
  gradDirty: DirtyBounds;
  spineDirty: DirtyBounds;
}

export interface StageCanvas extends OutlineCanvasView {
  readonly shadeOnly: boolean;
  readonly silhouetteRgb: RgbTriple | null;
  readonly ramps: ReadonlyMap<string, RampLut>;
  readonly telemetry: TelemetryDraft | null;
}

export interface GeometryState {
  readonly width: number;
  readonly height: number;
  readonly wrap: boolean;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly layerSdfs: Map<string, Float32Array>;
  readonly lastClipConsumer: ReadonlyMap<string, number>;
  readonly fullSdfClipTargets: ReadonlySet<string>;
  readonly scratch: SdfScratchState;
  readonly telemetry: TelemetryDraft;
  readonly defaultLight: Point;
}

export interface PaintSdfCtx {
  readonly canvases: readonly StageCanvas[];
  readonly width: number;
  readonly ramps: ReadonlyMap<string, RampLut>;
  readonly region: RasterizedSdf;
  readonly materialId: string;
  readonly shade: SpriteShade;
  readonly preparedLight: PreparedShadeLight | null;
  readonly grain: SpriteGrain;
  readonly pattern: PreparedPattern | undefined;
  readonly owner: SpritePixelEvidence;
  readonly overlayOnly: boolean;
  readonly layerAlpha: number;
  readonly clip: SpriteClip['clip'];
  readonly bx0: number;
  readonly by0: number;
  readonly bw: number;
  readonly bh: number;
  readonly halfThickness: number;
  readonly alphas: Float64Array;
}

// --- Shape bounding boxes ---

const pointRangeBounds = (
  pts: readonly (readonly [number, number])[],
  pad: number,
  w: number,
  h: number,
): DirtyBounds => {
  let [minX, minY, maxX, maxY] = [w, h, 0, 0];
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [
    Math.max(0, Math.floor(minX - pad)),
    Math.max(0, Math.floor(minY - pad)),
    Math.min(w, Math.ceil(maxX + pad)),
    Math.min(h, Math.ceil(maxY + pad)),
  ];
};

const radialBounds = (
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  w: number,
  h: number,
): DirtyBounds => [
  Math.max(0, Math.floor(cx - rx)),
  Math.max(0, Math.floor(cy - ry)),
  Math.min(w, Math.ceil(cx + rx)),
  Math.min(h, Math.ceil(cy + ry)),
];

const segmentPad = (
  shape: Extract<ShapeSpec, { readonly kind: 'capsule' | 'line' | 'blade' }>,
): number => {
  if (shape.kind === 'capsule') return Math.max(shape.radius, shape.r2 ?? shape.radius) + 3;
  if (shape.kind === 'line') return shape.thickness * 0.5 + 3;
  return (
    Math.max(shape.base_width, shape.tip_width) * 0.5 +
    Math.abs(shape.belly) +
    Math.abs(shape.curve) +
    4
  );
};

const rawShapeBounds = (shape: ShapeSpec, w: number, h: number): DirtyBounds => {
  if (shape.kind === 'rect') {
    const pad = shape.rotation ? Math.max(shape.width, shape.height) * 0.5 + 4 : 3;
    return [
      Math.max(0, Math.floor(shape.x - pad)),
      Math.max(0, Math.floor(shape.y - pad)),
      Math.min(w, Math.ceil(shape.x + shape.width + pad)),
      Math.min(h, Math.ceil(shape.y + shape.height + pad)),
    ];
  }
  if (shape.kind === 'ellipse') {
    const pad = (shape.rotation ? Math.max(shape.rx, shape.ry) : 0) + 3;
    return radialBounds(shape.cx, shape.cy, shape.rx + pad, shape.ry + pad, w, h);
  }
  if (shape.kind === 'badge') {
    const [rx, ry] = badgeHalfExtents(shape, RETAINED_SDF_CUTOFF);
    return radialBounds(shape.cx, shape.cy, rx + 2, ry + 2, w, h);
  }
  if (shape.kind === 'ring' || shape.kind === 'arc') {
    const r = shape.radius + shape.thickness * 0.5 + 3;
    return radialBounds(shape.cx, shape.cy, r, r, w, h);
  }
  if (shape.kind === 'star') {
    const r = shape.outer_r + shape.roundness + 3;
    return radialBounds(shape.cx, shape.cy, r, r, w, h);
  }
  if (shape.kind === 'capsule' || shape.kind === 'line' || shape.kind === 'blade') {
    return pointRangeBounds(
      [
        [shape.x1, shape.y1],
        [shape.x2, shape.y2],
      ],
      segmentPad(shape),
      w,
      h,
    );
  }
  const pad =
    shape.kind === 'polygon'
      ? (shape.radius ?? 0) + 3
      : Math.max(shape.thickness, shape.end_thickness ?? shape.thickness) * 0.5 + 3;
  return pointRangeBounds(shape.points, pad, w, h);
};

export const shapeBounds = (
  shape: ShapeSpec,
  w: number,
  h: number,
  mirror: MirrorMode,
  feather = 0,
): DirtyBounds => {
  const [x0, y0, x1, y1] = rawShapeBounds(shape, w, h);
  const fPad = Math.ceil(feather);
  const [bx0, by0, bx1, by1] = [
    Math.max(0, x0 - fPad),
    Math.max(0, y0 - fPad),
    Math.min(w, x1 + fPad),
    Math.min(h, y1 + fPad),
  ];
  if (mirror === 'none') return [bx0, by0, bx1, by1];
  const mx0 = mirror === 'x' || mirror === 'xy' ? Math.min(bx0, w - bx1) : bx0;
  const mx1 = mirror === 'x' || mirror === 'xy' ? Math.max(bx1, w - bx0) : bx1;
  const my0 = mirror === 'y' || mirror === 'xy' ? Math.min(by0, h - by1) : by0;
  const my1 = mirror === 'y' || mirror === 'xy' ? Math.max(by1, h - by0) : by1;
  return [Math.max(0, mx0), Math.max(0, my0), Math.min(w, mx1), Math.min(h, my1)];
};

// --- Analytical SDF rasterization with reusable scratch buffers ---

const clampBounds = (bounds: DirtyBounds, w: number, h: number): DirtyBounds => {
  const x0 = Math.max(0, Math.min(w, Math.floor(bounds[0])));
  const y0 = Math.max(0, Math.min(h, Math.floor(bounds[1])));
  const x1 = Math.max(x0, Math.min(w, Math.ceil(bounds[2])));
  const y1 = Math.max(y0, Math.min(h, Math.ceil(bounds[3])));
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : EMPTY_BOUNDS;
};

const clearWindow = (
  field: Float32Array | Uint8Array,
  w: number,
  [x0, y0, x1, y1]: DirtyBounds,
  val: number,
): void => {
  if (x1 <= x0 || y1 <= y0) return;
  if (x0 === 0 && x1 === w) {
    field.fill(val, y0 * w, y1 * w);
    return;
  }
  for (let y = y0; y < y1; y += 1) field.fill(val, y * w + x0, y * w + x1);
};

const supersample4x4 = (sample: (px: number, py: number) => SdfSample, x: number, y: number) => {
  let sum = 0;
  for (let iy = 0; iy < 4; iy += 1) {
    const sy = y + (iy + 0.5) * 0.25;
    for (let ix = 0; ix < 4; ix += 1) {
      sum += clamp01(0.5 - sample(x + (ix + 0.5) * 0.25, sy).dist * COVERAGE_SLOPE);
    }
  }
  return sum * 0.0625;
};

const writeSdfWindow = (
  sample: (px: number, py: number) => SdfSample,
  w: number,
  [x0, y0, x1, y1]: DirtyBounds,
  sdf: Float32Array,
): void => {
  if (x0 >= x1) return;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) sdf[y * w + x] = sample(x + 0.5, y + 0.5).dist;
  }
};

const prepareScratch = (
  state: SdfScratchState,
  w: number,
  h: number,
  clamped: DirtyBounds,
  trackSpine: boolean,
  needsGradient: boolean,
  retainSdf: boolean,
): Float32Array => {
  clearWindow(state.coverage, w, state.coverageDirty, 0);
  clearWindow(state.gradX, w, state.gradDirty, 0);
  clearWindow(state.gradY, w, state.gradDirty, 0);
  state.coverageDirty = clamped;
  state.gradDirty = needsGradient ? clamped : EMPTY_BOUNDS;
  const sdf = retainSdf ? new Float32Array(w * h).fill(1e4) : state.sdf;
  if (!retainSdf) {
    clearWindow(state.sdf, w, state.sdfDirty, 1e4);
    state.sdfDirty = clamped;
  }
  if (trackSpine) {
    if (!state.spineValid || !state.spineT || !state.spinePerp) {
      const total = w * h;
      state.spineValid = new Uint8Array(total);
      state.spineT = new Float32Array(total);
      state.spinePerp = new Float32Array(total);
    } else {
      clearWindow(state.spineValid, w, state.spineDirty, 0);
      clearWindow(state.spineT, w, state.spineDirty, 0);
      clearWindow(state.spinePerp, w, state.spineDirty, 0);
    }
    state.spineDirty = clamped;
  }
  return sdf;
};

const writeSdfGradient = (
  sample: (px: number, py: number) => SdfSample,
  cx: number,
  cy: number,
  idx: number,
  state: SdfScratchState,
  gradientScale: number,
): void => {
  const step = GRADIENT_PROBE_OFFSET * gradientScale;
  const dx = sample(cx + step, cy).dist - sample(cx - step, cy).dist;
  const dy = sample(cx, cy + step).dist - sample(cx, cy - step).dist;
  const gLen = Math.hypot(dx, dy);
  if (gLen > 1e-6 * gradientScale) {
    state.gradX[idx] = dx / gLen;
    state.gradY[idx] = dy / gLen;
  }
};

const rasterizeSdfCell = (
  sample: (px: number, py: number) => SdfSample,
  state: SdfScratchState,
  sdf: Float32Array,
  w: number,
  x: number,
  y: number,
  feather: number,
  trackSpine: boolean,
  needsGradient: boolean,
  gradientScale: number,
): boolean => {
  const idx = y * w + x;
  const cx = x + 0.5;
  const cy = y + 0.5;
  const center = sample(cx, cy);
  sdf[idx] = center.dist;
  if (center.dist > SDF_EDGE_BAND) return false;
  const cov = center.dist < -SDF_EDGE_BAND ? 1 : supersample4x4(sample, x, y);
  const feathered =
    feather > 0 && cov > 0 ? cov * smoothstep01(clamp01(-center.dist / feather)) : cov;
  if (feathered <= 1e-3) return false;
  state.coverage[idx] = feathered;
  if (needsGradient) writeSdfGradient(sample, cx, cy, idx, state, gradientScale);
  if (trackSpine && center.spineT !== undefined && center.spinePerp !== undefined) {
    state.spineValid![idx] = 1;
    state.spineT![idx] = center.spineT;
    state.spinePerp![idx] = center.spinePerp;
  }
  return true;
};

const extendRetainedSdf = (
  sample: (px: number, py: number) => SdfSample,
  w: number,
  h: number,
  [x0, y0, x1, y1]: DirtyBounds,
  sdf: Float32Array,
  fullSdfDomain: boolean,
): void => {
  if (!fullSdfDomain && x0 === x1) return;
  const [left, top, right, bottom]: DirtyBounds = fullSdfDomain
    ? [0, 0, w, h]
    : clampBounds(
        [
          x0 - CLIP_FIELD_MARGIN,
          y0 - CLIP_FIELD_MARGIN,
          x1 + CLIP_FIELD_MARGIN,
          y1 + CLIP_FIELD_MARGIN,
        ],
        w,
        h,
      );
  writeSdfWindow(sample, w, [left, top, right, y0], sdf);
  writeSdfWindow(sample, w, [left, y0, x0, y1], sdf);
  writeSdfWindow(sample, w, [x1, y0, right, y1], sdf);
  writeSdfWindow(sample, w, [left, y1, right, bottom], sdf);
};

const recordActiveCoord = (box: number[], x: number, y: number): void => {
  if (x < box[0]!) box[0] = x;
  if (y < box[1]!) box[1] = y;
  if (x + 1 > box[2]!) box[2] = x + 1;
  if (y + 1 > box[3]!) box[3] = y + 1;
};

export const rasterizeSdfLayer = (
  geo: GeometryState,
  evalSdf: (px: number, py: number) => SdfSample,
  paintBounds: DirtyBounds,
  clipField: Float32Array | null,
  inset: number,
  feather: number,
  trackSpine: boolean,
  needsGradient: boolean,
  retainSdf: boolean,
  fullSdfDomain = false,
  gradientScale = 1,
): RasterizedSdf => {
  const { width: w, height: h, scratch: state, telemetry } = geo;
  const clamped = clampBounds(paintBounds, w, h);
  const sdf = prepareScratch(state, w, h, clamped, trackSpine, needsGradient, retainSdf);
  const recordClip = beginClipLayer(telemetry, clipField, inset);
  const sample = withClipField(evalSdf, w, h, clipField, inset);
  const [x0, y0, x1, y1] = clamped;
  const box = [w, h, 0, 0];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (
        rasterizeSdfCell(
          sample,
          state,
          sdf,
          w,
          x,
          y,
          feather,
          trackSpine,
          needsGradient,
          gradientScale,
        )
      ) {
        const idx = y * w + x;
        recordClip?.(idx, state.coverage[idx]!);
        recordActiveCoord(box, x, y);
      }
    }
  }
  if (retainSdf) extendRetainedSdf(sample, w, h, clamped, sdf, fullSdfDomain);
  const activeBounds: DirtyBounds =
    box[2]! > box[0]! ? [box[0]!, box[1]!, box[2]!, box[3]!] : EMPTY_BOUNDS;
  state.coverageDirty = activeBounds;
  if (needsGradient) state.gradDirty = activeBounds;
  if (trackSpine) state.spineDirty = activeBounds;
  return {
    width: w,
    height: h,
    sdf,
    coverage: state.coverage,
    gradX: state.gradX,
    gradY: state.gradY,
    spineValid: trackSpine ? state.spineValid : null,
    spineT: trackSpine ? state.spineT : null,
    spinePerp: trackSpine ? state.spinePerp : null,
    bounds: activeBounds,
  };
};

export const rasterizeFullCanvasSdf = (
  geo: GeometryState,
  clipField: Float32Array | null,
  inset: number,
  retainSdf: boolean,
): RasterizedSdf => {
  const { width: w, height: h, scratch: state } = geo;
  const bounds: DirtyBounds = w > 0 && h > 0 ? [0, 0, w, h] : EMPTY_BOUNDS;
  if (clipField) {
    return rasterizeSdfLayer(
      geo,
      (x, y) => ({ dist: -Math.min(x, w - x, y, h - y) }),
      bounds,
      clipField,
      inset,
      0,
      false,
      false,
      retainSdf,
    );
  }
  const sdf = retainSdf ? new Float32Array(w * h) : state.sdf;
  if (!retainSdf) state.sdfDirty = bounds;
  clearWindow(state.gradX, w, state.gradDirty, 0);
  clearWindow(state.gradY, w, state.gradDirty, 0);
  state.gradDirty = EMPTY_BOUNDS;
  state.coverageDirty = bounds;
  state.coverage.fill(1);
  for (let y = 0; y < h; y += 1) {
    const dy = Math.min(y + 0.5, h - (y + 0.5));
    for (let x = 0; x < w; x += 1) {
      sdf[y * w + x] = -Math.min(Math.min(x + 0.5, w - (x + 0.5)), dy);
    }
  }
  return {
    width: w,
    height: h,
    sdf,
    coverage: state.coverage,
    gradX: state.gradX,
    gradY: state.gradY,
    spineValid: null,
    spineT: null,
    spinePerp: null,
    bounds,
  };
};
