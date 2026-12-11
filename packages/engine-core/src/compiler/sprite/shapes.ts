import { clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import { MAX_PART_SCALE, type MirrorMode, type ShapeSpec } from '../../project/sprite/contract';
import { withClipField, type SdfSample } from './sdf';
import { badgeHalfExtents } from './sdfBadge';

export interface RasterizedSdf {
  readonly width: number;
  readonly height: number;
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  readonly spineT: Float32Array | null;
  readonly spinePerp: Float32Array | null;
  readonly bounds: readonly [number, number, number, number];
}

const SCRATCH_STATE = Symbol('sdfScratchState');

type DirtyBounds = readonly [number, number, number, number];

const EMPTY_BOUNDS: DirtyBounds = [0, 0, 0, 0];
const COVERAGE_SLOPE = 4;
const FULL_CANVAS_COVERAGE_SLOPE = 1.5;
const RETAINED_SDF_CUTOFF = Math.max(0.5 / COVERAGE_SLOPE, 0.5 / FULL_CANVAS_COVERAGE_SLOPE);
const GRADIENT_PROBE_OFFSET = 0.5;
// Keep the widest part probe and one additional center for bilinear sampling.
const CLIP_FIELD_MARGIN = Math.ceil(GRADIENT_PROBE_OFFSET * MAX_PART_SCALE) + 1;

interface SdfScratchState {
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  spineT: Float32Array | null;
  spinePerp: Float32Array | null;
  sdfDirty: DirtyBounds;
  coverageDirty: DirtyBounds;
  gradDirty: DirtyBounds;
  spineDirty: DirtyBounds;
}

/** A layer's sampling requirements and its handle to reusable full-canvas buffers. */
export interface SdfScratchBuffers {
  readonly width: number;
  readonly height: number;
  readonly needsGradient: boolean;
  readonly [SCRATCH_STATE]: SdfScratchState;
}

/** Allocates reusable full-canvas SDF scratch buffers shared across layers of one compile. */
export const createSdfScratchBuffers = (width: number, height: number): SdfScratchBuffers => {
  const total = width * height;
  return {
    width,
    height,
    needsGradient: true,
    [SCRATCH_STATE]: {
      sdf: new Float32Array(total).fill(1e4),
      coverage: new Float32Array(total),
      gradX: new Float32Array(total),
      gradY: new Float32Array(total),
      spineT: null,
      spinePerp: null,
      sdfDirty: EMPTY_BOUNDS,
      coverageDirty: EMPTY_BOUNDS,
      gradDirty: EMPTY_BOUNDS,
      spineDirty: EMPTY_BOUNDS,
    },
  };
};

const pointRangeBounds = (
  pts: readonly (readonly [number, number])[],
  pad: number,
  width: number,
  height: number,
): readonly [number, number, number, number] => {
  let minX = width;
  let minY = height;
  let maxX = 0;
  let maxY = 0;
  for (const [x, y] of pts) {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return [
    Math.max(0, Math.floor(minX - pad)),
    Math.max(0, Math.floor(minY - pad)),
    Math.min(width, Math.ceil(maxX + pad)),
    Math.min(height, Math.ceil(maxY + pad)),
  ];
};

const radialBounds = (
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  width: number,
  height: number,
): readonly [number, number, number, number] => [
  Math.max(0, Math.floor(cx - rx)),
  Math.max(0, Math.floor(cy - ry)),
  Math.min(width, Math.ceil(cx + rx)),
  Math.min(height, Math.ceil(cy + ry)),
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

const rectBounds = (
  shape: Extract<ShapeSpec, { readonly kind: 'rect' }>,
  width: number,
  height: number,
): readonly [number, number, number, number] => {
  const pad = shape.rotation ? Math.max(shape.width, shape.height) * 0.5 + 4 : 3;
  return [
    Math.max(0, Math.floor(shape.x - pad)),
    Math.max(0, Math.floor(shape.y - pad)),
    Math.min(width, Math.ceil(shape.x + shape.width + pad)),
    Math.min(height, Math.ceil(shape.y + shape.height + pad)),
  ];
};

const ellipseBounds = (
  shape: Extract<ShapeSpec, { readonly kind: 'ellipse' }>,
  width: number,
  height: number,
): readonly [number, number, number, number] => {
  const pad = (shape.rotation ? Math.max(shape.rx, shape.ry) : 0) + 3;
  return radialBounds(shape.cx, shape.cy, shape.rx + pad, shape.ry + pad, width, height);
};

const polyOrBezierPad = (
  shape: Extract<ShapeSpec, { readonly kind: 'polygon' | 'bezier' }>,
): number =>
  shape.kind === 'polygon'
    ? (shape.radius ?? 0) + 3
    : Math.max(shape.thickness, shape.end_thickness ?? shape.thickness) * 0.5 + 3;

const rawShapeBounds = (
  shape: ShapeSpec,
  width: number,
  height: number,
): readonly [number, number, number, number] => {
  if (shape.kind === 'rect') return rectBounds(shape, width, height);
  if (shape.kind === 'ellipse') return ellipseBounds(shape, width, height);
  if (shape.kind === 'badge') {
    // Round the widest zero-inset consumer cutoff out to whole pixels.
    const [rx, ry] = badgeHalfExtents(shape, RETAINED_SDF_CUTOFF);
    // A retained clip field also needs neighboring centers for bilinear sampling.
    const clipSamplePad = 2;
    return radialBounds(shape.cx, shape.cy, rx + clipSamplePad, ry + clipSamplePad, width, height);
  }
  if (shape.kind === 'ring' || shape.kind === 'arc') {
    const r = shape.radius + shape.thickness * 0.5 + 3;
    return radialBounds(shape.cx, shape.cy, r, r, width, height);
  }
  if (shape.kind === 'star') {
    const r = shape.outer_r + shape.roundness + 3;
    return radialBounds(shape.cx, shape.cy, r, r, width, height);
  }
  if (shape.kind === 'capsule' || shape.kind === 'line' || shape.kind === 'blade') {
    return pointRangeBounds(
      [
        [shape.x1, shape.y1],
        [shape.x2, shape.y2],
      ],
      segmentPad(shape),
      width,
      height,
    );
  }
  return pointRangeBounds(shape.points, polyOrBezierPad(shape), width, height);
};

export const shapeBounds = (
  shape: ShapeSpec,
  width: number,
  height: number,
  mirror: MirrorMode,
  feather = 0,
): readonly [number, number, number, number] => {
  const [x0, y0, x1, y1] = rawShapeBounds(shape, width, height);
  const fPad = Math.ceil(feather);
  const bx0 = Math.max(0, x0 - fPad);
  const by0 = Math.max(0, y0 - fPad);
  const bx1 = Math.min(width, x1 + fPad);
  const by1 = Math.min(height, y1 + fPad);
  if (mirror === 'none') return [bx0, by0, bx1, by1];
  const mx0 = mirror === 'x' || mirror === 'xy' ? Math.min(bx0, width - bx1) : bx0;
  const mx1 = mirror === 'x' || mirror === 'xy' ? Math.max(bx1, width - bx0) : bx1;
  const my0 = mirror === 'y' || mirror === 'xy' ? Math.min(by0, height - by1) : by0;
  const my1 = mirror === 'y' || mirror === 'xy' ? Math.max(by1, height - by0) : by1;
  return [Math.max(0, mx0), Math.max(0, my0), Math.min(width, mx1), Math.min(height, my1)];
};

const supersample4x4 = (
  sample: (px: number, py: number) => SdfSample,
  x: number,
  y: number,
): number => {
  let sum = 0;
  for (let iy = 0; iy < 4; iy += 1) {
    const sy = y + (iy + 0.5) * 0.25;
    for (let ix = 0; ix < 4; ix += 1) {
      sum += clamp01(0.5 - sample(x + (ix + 0.5) * 0.25, sy).dist * COVERAGE_SLOPE);
    }
  }
  return sum * 0.0625;
};

type SdfBufferSet = Omit<RasterizedSdf, 'width' | 'height' | 'bounds'> & {
  readonly state: SdfScratchState | null;
  readonly needsGradient: boolean;
};

const writeSdfGradient = (
  sample: (px: number, py: number) => SdfSample,
  cx: number,
  cy: number,
  idx: number,
  bufs: SdfBufferSet,
  gradientScale: number,
): void => {
  // Use a half-pixel offset in the shape or part's own coordinate space.
  const step = GRADIENT_PROBE_OFFSET * gradientScale;
  const dx = sample(cx + step, cy).dist - sample(cx - step, cy).dist;
  const dy = sample(cx, cy + step).dist - sample(cx, cy - step).dist;
  const gLen = Math.hypot(dx, dy);
  if (gLen > 1e-6 * gradientScale) {
    bufs.gradX[idx] = dx / gLen;
    bufs.gradY[idx] = dy / gLen;
  }
};

const rasterizeSdfCell = (
  sample: (px: number, py: number) => SdfSample,
  width: number,
  x: number,
  y: number,
  feather: number,
  bufs: SdfBufferSet,
  gradientScale: number,
): boolean => {
  const idx = y * width + x;
  const cx = x + 0.5;
  const cy = y + 0.5;
  const center = sample(cx, cy);
  bufs.sdf[idx] = center.dist;
  if (center.dist > 1.5) return false;
  const cov = center.dist < -1.5 ? 1 : supersample4x4(sample, x, y);
  const feathered =
    feather > 0 && cov > 0 ? cov * smoothstep01(clamp01(-center.dist / feather)) : cov;
  if (feathered <= 1e-3) return false;
  bufs.coverage[idx] = feathered;
  if (bufs.needsGradient) writeSdfGradient(sample, cx, cy, idx, bufs, gradientScale);
  if (
    bufs.spineT &&
    bufs.spinePerp &&
    center.spineT !== undefined &&
    center.spinePerp !== undefined
  ) {
    bufs.spineT[idx] = center.spineT;
    bufs.spinePerp[idx] = center.spinePerp;
  }
  return true;
};

const recordActiveCoord = (box: number[], x: number, y: number): void => {
  if (x < box[0]!) box[0] = x;
  if (y < box[1]!) box[1] = y;
  if (x + 1 > box[2]!) box[2] = x + 1;
  if (y + 1 > box[3]!) box[3] = y + 1;
};

const clampBounds = (bounds: DirtyBounds, width: number, height: number): DirtyBounds => {
  const x0 = Math.max(0, Math.min(width, Math.floor(bounds[0])));
  const y0 = Math.max(0, Math.min(height, Math.floor(bounds[1])));
  const x1 = Math.max(x0, Math.min(width, Math.ceil(bounds[2])));
  const y1 = Math.max(y0, Math.min(height, Math.ceil(bounds[3])));
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : EMPTY_BOUNDS;
};

const clearWindow = (
  field: Float32Array,
  width: number,
  window: DirtyBounds,
  value: number,
): void => {
  const [x0, y0, x1, y1] = window;
  if (x1 <= x0 || y1 <= y0) return;
  if (x0 === 0 && x1 === width) {
    field.fill(value, y0 * width, y1 * width);
    return;
  }
  for (let y = y0; y < y1; y += 1) field.fill(value, y * width + x0, y * width + x1);
};

const readScratchState = (
  scratch: SdfScratchBuffers,
  width: number,
  height: number,
): SdfScratchState => {
  if (scratch.width !== width || scratch.height !== height) {
    throw new RangeError(
      `SDF scratch dimensions (${scratch.width}x${scratch.height}) do not match layer (${width}x${height}).`,
    );
  }
  return scratch[SCRATCH_STATE];
};

const prepareSpineScratch = (
  state: SdfScratchState,
  width: number,
  total: number,
  dirty: DirtyBounds,
): void => {
  if (!state.spineT || !state.spinePerp) {
    state.spineT = new Float32Array(total);
    state.spinePerp = new Float32Array(total);
  } else {
    clearWindow(state.spineT, width, state.spineDirty, 0);
    clearWindow(state.spinePerp, width, state.spineDirty, 0);
  }
  state.spineDirty = dirty;
};

const acquireSdfBuffers = (
  width: number,
  height: number,
  clampedBounds: DirtyBounds,
  trackSpine: boolean,
  scratch: SdfScratchBuffers | undefined,
  retainSdf: boolean,
): SdfBufferSet => {
  const total = width * height;
  if (!scratch) {
    return {
      state: null,
      needsGradient: true,
      sdf: new Float32Array(total).fill(1e4),
      coverage: new Float32Array(total),
      gradX: new Float32Array(total),
      gradY: new Float32Array(total),
      spineT: trackSpine ? new Float32Array(total) : null,
      spinePerp: trackSpine ? new Float32Array(total) : null,
    };
  }
  const state = readScratchState(scratch, width, height);
  clearWindow(state.coverage, width, state.coverageDirty, 0);
  clearWindow(state.gradX, width, state.gradDirty, 0);
  clearWindow(state.gradY, width, state.gradDirty, 0);
  state.coverageDirty = clampedBounds;
  state.gradDirty = scratch.needsGradient ? clampedBounds : EMPTY_BOUNDS;
  const sdf = retainSdf ? new Float32Array(total).fill(1e4) : state.sdf;
  if (!retainSdf) {
    clearWindow(state.sdf, width, state.sdfDirty, 1e4);
    state.sdfDirty = clampedBounds;
  }
  if (trackSpine) prepareSpineScratch(state, width, total, clampedBounds);
  const { coverage, gradX, gradY } = state;
  const spineT = trackSpine ? state.spineT : null;
  const spinePerp = trackSpine ? state.spinePerp : null;
  return {
    state,
    needsGradient: scratch.needsGradient,
    sdf,
    coverage,
    gradX,
    gradY,
    spineT,
    spinePerp,
  };
};

const writeSdfWindow = (
  sample: (px: number, py: number) => SdfSample,
  width: number,
  [x0, y0, x1, y1]: DirtyBounds,
  sdf: Float32Array,
): void => {
  if (x0 >= x1) return;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      sdf[y * width + x] = sample(x + 0.5, y + 0.5).dist;
    }
  }
};

const extendRetainedSdf = (
  sample: (px: number, py: number) => SdfSample,
  width: number,
  height: number,
  [x0, y0, x1, y1]: DirtyBounds,
  sdf: Float32Array,
  fullSdfDomain: boolean,
): void => {
  if (!fullSdfDomain && x0 === x1) return;
  const [left, top, right, bottom]: DirtyBounds = fullSdfDomain
    ? [0, 0, width, height]
    : clampBounds(
        [
          x0 - CLIP_FIELD_MARGIN,
          y0 - CLIP_FIELD_MARGIN,
          x1 + CLIP_FIELD_MARGIN,
          y1 + CLIP_FIELD_MARGIN,
        ],
        width,
        height,
      );
  writeSdfWindow(sample, width, [left, top, right, y0], sdf);
  writeSdfWindow(sample, width, [left, y0, x0, y1], sdf);
  writeSdfWindow(sample, width, [x1, y0, right, y1], sdf);
  writeSdfWindow(sample, width, [left, y1, right, bottom], sdf);
};

/**
 * Evaluates a full analytical SDF layer across its paint bounds using 4x4 subpixel
 * supersampling on the boundary band, on-demand edge gradients, and boolean clipping.
 * Retained clip fields include gradient neighbors, or the whole canvas for expanding clips.
 */
export const rasterizeSdfLayer = (
  evalSdf: (px: number, py: number) => SdfSample,
  width: number,
  height: number,
  paintBounds: DirtyBounds,
  clipField: Float32Array | null = null,
  inset = 0,
  feather = 0,
  trackSpine = false,
  scratch?: SdfScratchBuffers,
  retainSdf = false,
  fullSdfDomain = false,
  gradientScale = 1,
): RasterizedSdf => {
  const clampedBounds = clampBounds(paintBounds, width, height);
  const bufs = acquireSdfBuffers(width, height, clampedBounds, trackSpine, scratch, retainSdf);
  const sample = withClipField(evalSdf, width, height, clipField, inset);
  const [x0, y0, x1, y1] = clampedBounds;
  const box = [width, height, 0, 0];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (rasterizeSdfCell(sample, width, x, y, feather, bufs, gradientScale)) {
        recordActiveCoord(box, x, y);
      }
    }
  }
  if (retainSdf) {
    extendRetainedSdf(sample, width, height, clampedBounds, bufs.sdf, fullSdfDomain);
  }
  const activeBounds: DirtyBounds =
    box[2]! > box[0]! ? [box[0]!, box[1]!, box[2]!, box[3]!] : EMPTY_BOUNDS;
  if (bufs.state) {
    bufs.state.coverageDirty = activeBounds;
    if (bufs.needsGradient) bufs.state.gradDirty = activeBounds;
    if (trackSpine) bufs.state.spineDirty = activeBounds;
  }
  const { sdf, coverage, gradX, gradY, spineT, spinePerp } = bufs;
  return { width, height, sdf, coverage, gradX, gradY, spineT, spinePerp, bounds: activeBounds };
};

/** Populates a full-canvas SDF region (for `fill` and `pattern` layers) using shared scratch state. */
export const rasterizeFullCanvasSdf = (
  width: number,
  height: number,
  clipField: Float32Array | null,
  inset: number,
  scratch: SdfScratchBuffers,
  retainSdf: boolean,
): RasterizedSdf => {
  const state = readScratchState(scratch, width, height);
  const bounds: DirtyBounds = width > 0 && height > 0 ? [0, 0, width, height] : EMPTY_BOUNDS;
  const total = width * height;
  const sdf = retainSdf ? new Float32Array(total) : state.sdf;
  if (!retainSdf) state.sdfDirty = bounds;
  clearWindow(state.gradX, width, state.gradDirty, 0);
  clearWindow(state.gradY, width, state.gradDirty, 0);
  state.gradDirty = EMPTY_BOUNDS;
  state.coverageDirty = bounds;
  if (clipField) {
    for (let i = 0; i < total; i += 1) {
      const cd = clipField[i]! + inset;
      sdf[i] = cd;
      state.coverage[i] = Math.max(0, Math.min(1, 0.5 - cd * FULL_CANVAS_COVERAGE_SLOPE));
    }
  } else {
    state.coverage.fill(1);
    for (let y = 0; y < height; y += 1) {
      const dy = Math.min(y + 0.5, height - (y + 0.5));
      for (let x = 0; x < width; x += 1) {
        sdf[y * width + x] = -Math.min(Math.min(x + 0.5, width - (x + 0.5)), dy);
      }
    }
  }
  const { coverage, gradX, gradY } = state;
  return { width, height, sdf, coverage, gradX, gradY, spineT: null, spinePerp: null, bounds };
};
