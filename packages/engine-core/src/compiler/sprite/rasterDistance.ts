import { clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import { MAX_PART_SCALE, type MirrorMode, type Point } from '../../project/sprite/contract';
import type { ShapeSpec } from '../../textures/shape/contract';
import { withClipField, type SdfSample } from '../../textures/shape/sdf';
import { badgeHalfExtents } from '../../textures/shape/sdfBadge';
import {
  clampBounds,
  clearRect,
  EMPTY_BOUNDS,
  forEachBounds,
  inBounds,
  type Bounds,
} from '../rasterKernel';
import { SDF_EDGE_BAND } from './contract';

const COVERAGE_SLOPE = 4;
const RETAINED_SDF_CUTOFF = 0.5 / COVERAGE_SLOPE;
const GRADIENT_PROBE_OFFSET = 0.5;
const CLIP_FIELD_MARGIN = Math.ceil(GRADIENT_PROBE_OFFSET * MAX_PART_SCALE) + 1;
export const CONTACT_SHADOW_BAND = 3;

export const expandContactBounds = (
  [x0, y0, x1, y1]: Bounds,
  [lx, ly]: Point,
  basePad = 0,
): Bounds => [
  x0 - Math.max(basePad, CONTACT_SHADOW_BAND - Math.min(0, lx)),
  y0 - Math.max(basePad, CONTACT_SHADOW_BAND - Math.min(0, ly)),
  x1 + Math.max(basePad, CONTACT_SHADOW_BAND + Math.max(0, lx)),
  y1 + Math.max(basePad, CONTACT_SHADOW_BAND + Math.max(0, ly)),
];

export interface SdfScratchState {
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  spineValid: Uint8Array | null;
  spinePerp: Float32Array | null;
  sdfDirty: Bounds;
  coverageDirty: Bounds;
  gradDirty: Bounds;
  spineDirty: Bounds;
}

interface RasterSdfOpts {
  readonly clipField: Float32Array | null;
  readonly inset?: number;
  readonly feather?: number;
  readonly trackSpine?: boolean;
  readonly needsGradient?: boolean;
  readonly retainSdf?: boolean;
  readonly fullSdfDomain?: boolean;
  readonly gradientScale?: number;
  readonly onClipCell?: ((idx: number, coverage: number) => void) | null;
}

export interface SdfRegionResult {
  readonly sdf: Float32Array;
  readonly bounds: Bounds;
  readonly hasSpine: boolean;
}

export const createSdfScratch = (total: number): SdfScratchState => ({
  sdf: new Float32Array(total).fill(1e4),
  coverage: new Float32Array(total),
  gradX: new Float32Array(total),
  gradY: new Float32Array(total),
  spineValid: null,
  spinePerp: null,
  sdfDirty: EMPTY_BOUNDS,
  coverageDirty: EMPTY_BOUNDS,
  gradDirty: EMPTY_BOUNDS,
  spineDirty: EMPTY_BOUNDS,
});

// --- Shape bounding boxes ---

const rawBox = (x0: number, y0: number, x1: number, y1: number, w: number, h: number): Bounds => [
  Math.max(0, Math.floor(x0)),
  Math.max(0, Math.floor(y0)),
  Math.min(w, Math.ceil(x1)),
  Math.min(h, Math.ceil(y1)),
];

const pointRangeBounds = (
  pts: readonly (readonly [number, number])[],
  pad: number,
  w: number,
  h: number,
): Bounds => {
  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return rawBox(minX - pad, minY - pad, maxX + pad, maxY + pad, w, h);
};

const rawShapeBounds = (shape: ShapeSpec, w: number, h: number): Bounds => {
  const centered = (cx: number, cy: number, rx: number, ry: number) =>
    rawBox(cx - rx, cy - ry, cx + rx, cy + ry, w, h);
  if (shape.kind === 'rect') {
    const pad = shape.rotation ? Math.max(shape.width, shape.height) * 0.5 + 4 : 3;
    return rawBox(
      shape.x - pad,
      shape.y - pad,
      shape.x + shape.width + pad,
      shape.y + shape.height + pad,
      w,
      h,
    );
  }
  if (shape.kind === 'ellipse') {
    const pad = (shape.rotation ? Math.max(shape.rx, shape.ry) : 0) + 3;
    return centered(shape.cx, shape.cy, shape.rx + pad, shape.ry + pad);
  }
  if (shape.kind === 'badge') {
    const [rx, ry] = badgeHalfExtents(shape, RETAINED_SDF_CUTOFF);
    return centered(shape.cx, shape.cy, rx + 2, ry + 2);
  }
  if (shape.kind === 'ring' || shape.kind === 'arc') {
    const r = shape.radius + shape.thickness * 0.5 + 3;
    return centered(shape.cx, shape.cy, r, r);
  }
  if (shape.kind === 'star') {
    const r = shape.outer_r + shape.roundness + 3;
    return centered(shape.cx, shape.cy, r, r);
  }
  if (shape.kind === 'capsule' || shape.kind === 'line' || shape.kind === 'blade') {
    const pad =
      shape.kind === 'capsule'
        ? Math.max(shape.radius, shape.r2 ?? shape.radius) + 3
        : shape.kind === 'line'
          ? shape.thickness * 0.5 + 3
          : Math.max(shape.base_width, shape.tip_width) * 0.5 +
            Math.abs(shape.belly) +
            Math.abs(shape.curve) +
            4;
    return pointRangeBounds(
      [
        [shape.x1, shape.y1],
        [shape.x2, shape.y2],
      ],
      pad,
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
): Bounds => {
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

export const regionHalfThickness = (
  sdf: Float32Array,
  w: number,
  h: number,
  bounds: Bounds,
): number => {
  let peak = 0;
  let bx = bounds[0];
  let by = bounds[1];
  for (let y = bounds[1]; y < bounds[3]; y += 1) {
    const row = y * w;
    for (let x = bounds[0]; x < bounds[2]; x += 1) {
      const d = -sdf[row + x]!;
      if (d > peak) {
        peak = d;
        bx = x;
        by = y;
      }
    }
  }
  if (peak <= 0) return 1;
  const at = (x: number, y: number) => (inBounds(x, y, w, h) ? -sdf[y * w + x]! : 0);
  const best = Math.max(at(bx - 1, by), at(bx + 1, by), at(bx, by - 1), at(bx, by + 1));
  return Math.max(1, (peak + best + 1) * 0.5);
};

// --- Analytical SDF rasterization with reusable scratch buffers ---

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

const resetGradScratch = (state: SdfScratchState, w: number, dirty: Bounds): void => {
  clearRect(state.gradX, w, state.gradDirty, 0);
  clearRect(state.gradY, w, state.gradDirty, 0);
  state.gradDirty = dirty;
};

const prepareScratch = (
  state: SdfScratchState,
  w: number,
  h: number,
  clamped: Bounds,
  trackSpine: boolean,
  needsGradient: boolean,
  retainSdf: boolean,
): Float32Array => {
  clearRect(state.coverage, w, state.coverageDirty, 0);
  resetGradScratch(state, w, needsGradient ? clamped : EMPTY_BOUNDS);
  state.coverageDirty = clamped;
  const sdf = retainSdf ? new Float32Array(w * h).fill(1e4) : state.sdf;
  if (!retainSdf) {
    clearRect(state.sdf, w, state.sdfDirty, 1e4);
    state.sdfDirty = clamped;
  }
  if (trackSpine) {
    if (!state.spineValid || !state.spinePerp) {
      const total = w * h;
      state.spineValid = new Uint8Array(total);
      state.spinePerp = new Float32Array(total);
    } else {
      clearRect(state.spineValid, w, state.spineDirty, 0);
      clearRect(state.spinePerp, w, state.spineDirty, 0);
    }
    state.spineDirty = clamped;
  }
  return sdf;
};

const rasterizeSdfCell = (
  sample: (px: number, py: number) => SdfSample,
  state: SdfScratchState,
  sdf: Float32Array,
  idx: number,
  x: number,
  y: number,
  opts: RasterSdfOpts,
): boolean => {
  const cx = x + 0.5;
  const cy = y + 0.5;
  const center = sample(cx, cy);
  sdf[idx] = center.dist;
  if (center.dist > SDF_EDGE_BAND) return false;
  const cov = center.dist < -SDF_EDGE_BAND ? 1 : supersample4x4(sample, x, y);
  const feather = opts.feather ?? 0;
  const feathered =
    feather > 0 && cov > 0 ? cov * smoothstep01(clamp01(-center.dist / feather)) : cov;
  if (feathered <= 1e-3) return false;
  state.coverage[idx] = feathered;
  if (opts.needsGradient) {
    const scale = opts.gradientScale ?? 1;
    const step = GRADIENT_PROBE_OFFSET * scale;
    const dx = sample(cx + step, cy).dist - sample(cx - step, cy).dist;
    const dy = sample(cx, cy + step).dist - sample(cx, cy - step).dist;
    const gLen = Math.hypot(dx, dy);
    if (gLen > 1e-6 * scale) {
      state.gradX[idx] = dx / gLen;
      state.gradY[idx] = dy / gLen;
    }
  }
  if (opts.trackSpine && center.spineT !== undefined && center.spinePerp !== undefined) {
    state.spineValid![idx] = 1;
    state.spinePerp![idx] = center.spinePerp;
  }
  return true;
};

const extendRetainedSdf = (
  sample: (px: number, py: number) => SdfSample,
  w: number,
  h: number,
  [x0, y0, x1, y1]: Bounds,
  sdf: Float32Array,
  fullSdfDomain: boolean,
): void => {
  if (!fullSdfDomain && x0 === x1) return;
  const [left, top, right, bottom]: Bounds = fullSdfDomain
    ? [0, 0, w, h]
    : clampBounds(
        x0 - CLIP_FIELD_MARGIN,
        y0 - CLIP_FIELD_MARGIN,
        x1 + CLIP_FIELD_MARGIN,
        y1 + CLIP_FIELD_MARGIN,
        w,
        h,
      );
  const writeWin = (b: Bounds) =>
    forEachBounds(b, w, (x, y, idx) => {
      sdf[idx] = sample(x + 0.5, y + 0.5).dist;
    });
  writeWin([left, top, right, y0]);
  writeWin([left, y0, x0, y1]);
  writeWin([x1, y0, right, y1]);
  writeWin([left, y1, right, bottom]);
};

export const rasterizeSdfLayer = (
  state: SdfScratchState,
  w: number,
  h: number,
  evalSdf: (px: number, py: number) => SdfSample,
  paintBounds: Bounds,
  opts: RasterSdfOpts,
): SdfRegionResult => {
  const clamped = clampBounds(paintBounds[0], paintBounds[1], paintBounds[2], paintBounds[3], w, h);
  const trackSpine = opts.trackSpine ?? false;
  const needsGradient = opts.needsGradient ?? false;
  const retainSdf = opts.retainSdf ?? false;
  const sdf = prepareScratch(state, w, h, clamped, trackSpine, needsGradient, retainSdf);
  const sample = withClipField(evalSdf, w, h, opts.clipField, opts.inset ?? 0);
  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  const [cx0, cy0, cx1, cy1] = clamped;
  for (let y = cy0; y < cy1; y += 1) {
    const row = y * w;
    for (let x = cx0; x < cx1; x += 1) {
      const idx = row + x;
      if (!rasterizeSdfCell(sample, state, sdf, idx, x, y, opts)) continue;
      opts.onClipCell?.(idx, state.coverage[idx]!);
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x + 1 > maxX) maxX = x + 1;
      if (y + 1 > maxY) maxY = y + 1;
    }
  }
  if (retainSdf) extendRetainedSdf(sample, w, h, clamped, sdf, opts.fullSdfDomain ?? false);
  const bounds: Bounds = maxX > minX ? [minX, minY, maxX, maxY] : EMPTY_BOUNDS;
  state.coverageDirty = bounds;
  if (needsGradient) state.gradDirty = bounds;
  if (trackSpine) state.spineDirty = bounds;
  return { sdf, bounds, hasSpine: trackSpine };
};

export const rasterizeFullCanvasSdf = (
  state: SdfScratchState,
  w: number,
  h: number,
  clipField: Float32Array | null,
  inset: number,
  retainSdf: boolean,
  onClipCell?: ((idx: number, coverage: number) => void) | null,
): SdfRegionResult => {
  const bounds: Bounds = w > 0 && h > 0 ? [0, 0, w, h] : EMPTY_BOUNDS;
  if (clipField) {
    return rasterizeSdfLayer(
      state,
      w,
      h,
      (x, y) => ({ dist: -Math.min(x, w - x, y, h - y) }),
      bounds,
      {
        clipField,
        inset,
        retainSdf,
        onClipCell,
      },
    );
  }
  const sdf = retainSdf ? new Float32Array(w * h) : state.sdf;
  if (!retainSdf) state.sdfDirty = bounds;
  resetGradScratch(state, w, EMPTY_BOUNDS);
  state.coverageDirty = bounds;
  state.coverage.fill(1);
  forEachBounds(bounds, w, (x, y, idx) => {
    sdf[idx] = -Math.min(x + 0.5, w - (x + 0.5), y + 0.5, h - (y + 0.5));
  });
  return { sdf, bounds, hasSpine: false };
};
