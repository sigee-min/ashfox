import { clamp01, smoothstep01 } from '@ashfox/internal-contracts';
import type { MirrorMode, ShapeSpec, SpriteMask } from '../../project/sprite/contract';
import { evalMaskSdf, type SdfSample } from './sdf';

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

export interface SdfScratchBuffers {
  readonly width: number;
  readonly height: number;
  readonly sdf: Float32Array;
  readonly coverage: Float32Array;
  readonly gradX: Float32Array;
  readonly gradY: Float32Array;
  spineT: Float32Array | null;
  spinePerp: Float32Array | null;
}

/** Allocates reusable full-canvas SDF scratch buffers shared across layers of one compile. */
export const createSdfScratchBuffers = (width: number, height: number): SdfScratchBuffers => {
  const total = width * height;
  return {
    width,
    height,
    sdf: new Float32Array(total),
    coverage: new Float32Array(total),
    gradX: new Float32Array(total),
    gradY: new Float32Array(total),
    spineT: null,
    spinePerp: null,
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

const ellipseOrBadgeBounds = (
  shape: Extract<ShapeSpec, { readonly kind: 'ellipse' | 'badge' }>,
  width: number,
  height: number,
): readonly [number, number, number, number] => {
  const pad =
    (shape.rotation ? Math.max(shape.rx, shape.ry) : 0) + (shape.kind === 'badge' ? 6 : 3);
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
  if (shape.kind === 'ellipse' || shape.kind === 'badge') {
    return ellipseOrBadgeBounds(shape, width, height);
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

/** Sample a pre-computed canvas SDF field bilinearly at subpixel coordinate `(sx, sy)`. */
const sampleSdfField = (
  field: Float32Array,
  width: number,
  height: number,
  sx: number,
  sy: number,
): number => {
  const fx = Math.max(0, Math.min(width - 1.0001, sx - 0.5));
  const fy = Math.max(0, Math.min(height - 1.0001, sy - 0.5));
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const a = field[y0 * width + x0]!;
  const b = field[y0 * width + x1]!;
  const c = field[y1 * width + x0]!;
  const d = field[y1 * width + x1]!;
  return (a + (b - a) * tx) * (1 - ty) + (c + (d - c) * tx) * ty;
};

const sampleClippedDist = (
  evalSdf: (px: number, py: number) => SdfSample,
  px: number,
  py: number,
  width: number,
  height: number,
  clipField: Float32Array | null,
  inset: number,
): SdfSample => {
  const s = evalSdf(px, py);
  if (!clipField) return s;
  const cd = sampleSdfField(clipField, width, height, px, py) + inset;
  return cd > s.dist ? { ...s, dist: cd } : s;
};

const supersample4x4 = (
  evalSdf: (px: number, py: number) => SdfSample,
  x: number,
  y: number,
  width: number,
  height: number,
  clipField: Float32Array | null,
  inset: number,
): number => {
  let sum = 0;
  for (let iy = 0; iy < 4; iy += 1) {
    const sy = y + (iy + 0.5) * 0.25;
    for (let ix = 0; ix < 4; ix += 1) {
      const sx = x + (ix + 0.5) * 0.25;
      const d = sampleClippedDist(evalSdf, sx, sy, width, height, clipField, inset).dist;
      sum += clamp01(0.5 - d * 4.0);
    }
  }
  return sum * 0.0625;
};

const rasterizeSdfCell = (
  evalSdf: (px: number, py: number) => SdfSample,
  width: number,
  height: number,
  x: number,
  y: number,
  clipField: Float32Array | null,
  inset: number,
  feather: number,
  sdf: Float32Array,
  coverage: Float32Array,
  gradX: Float32Array,
  gradY: Float32Array,
  spineT: Float32Array | null,
  spinePerp: Float32Array | null,
): boolean => {
  const idx = y * width + x;
  const cx = x + 0.5;
  const cy = y + 0.5;
  const center = sampleClippedDist(evalSdf, cx, cy, width, height, clipField, inset);
  sdf[idx] = center.dist;
  if (center.dist > 1.5) return false;
  const cov =
    center.dist < -1.5 ? 1 : supersample4x4(evalSdf, x, y, width, height, clipField, inset);
  const feathered =
    feather > 0 && cov > 0 ? cov * smoothstep01(clamp01(-center.dist / feather)) : cov;
  if (feathered <= 1e-3) return false;
  coverage[idx] = feathered;
  const dx =
    sampleClippedDist(evalSdf, cx + 0.5, cy, width, height, clipField, inset).dist -
    sampleClippedDist(evalSdf, cx - 0.5, cy, width, height, clipField, inset).dist;
  const dy =
    sampleClippedDist(evalSdf, cx, cy + 0.5, width, height, clipField, inset).dist -
    sampleClippedDist(evalSdf, cx, cy - 0.5, width, height, clipField, inset).dist;
  const gLen = Math.hypot(dx, dy);
  if (gLen > 1e-6) {
    gradX[idx] = dx / gLen;
    gradY[idx] = dy / gLen;
  }
  if (spineT && spinePerp && center.spineT !== undefined && center.spinePerp !== undefined) {
    spineT[idx] = center.spineT;
    spinePerp[idx] = center.spinePerp;
  }
  return true;
};

const recordActiveCoord = (box: number[], x: number, y: number): void => {
  if (x < box[0]!) box[0] = x;
  if (y < box[1]!) box[1] = y;
  if (x + 1 > box[2]!) box[2] = x + 1;
  if (y + 1 > box[3]!) box[3] = y + 1;
};

const acquireSdfBuffers = (
  total: number,
  trackSpine: boolean,
  scratch: SdfScratchBuffers | undefined,
  retainSdf: boolean,
) => {
  if (!scratch) {
    return {
      sdf: new Float32Array(total).fill(1e4),
      coverage: new Float32Array(total),
      gradX: new Float32Array(total),
      gradY: new Float32Array(total),
      spineT: trackSpine ? new Float32Array(total) : null,
      spinePerp: trackSpine ? new Float32Array(total) : null,
    };
  }
  if (trackSpine) {
    scratch.spineT = (scratch.spineT ?? new Float32Array(total)).fill(0);
    scratch.spinePerp = (scratch.spinePerp ?? new Float32Array(total)).fill(0);
  }
  return {
    sdf: retainSdf ? new Float32Array(total).fill(1e4) : scratch.sdf.fill(1e4),
    coverage: scratch.coverage.fill(0),
    gradX: scratch.gradX.fill(0),
    gradY: scratch.gradY.fill(0),
    spineT: trackSpine ? scratch.spineT : null,
    spinePerp: trackSpine ? scratch.spinePerp : null,
  };
};

/**
 * Evaluates a full analytical SDF layer across its bounding box using 4x4 subpixel
 * supersampling on the boundary band, analytical edge gradients, and boolean clipping.
 */
export const rasterizeSdfLayer = (
  evalSdf: (px: number, py: number) => SdfSample,
  width: number,
  height: number,
  bounds: readonly [number, number, number, number],
  clipField: Float32Array | null = null,
  inset = 0,
  feather = 0,
  trackSpine = false,
  scratch?: SdfScratchBuffers,
  retainSdf = false,
): RasterizedSdf => {
  const { sdf, coverage, gradX, gradY, spineT, spinePerp } = acquireSdfBuffers(
    width * height,
    trackSpine,
    scratch,
    retainSdf,
  );
  const [x0, y0, x1, y1] = bounds;
  const box = [width, height, 0, 0];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const hit = rasterizeSdfCell(
        evalSdf,
        width,
        height,
        x,
        y,
        clipField,
        inset,
        feather,
        sdf,
        coverage,
        gradX,
        gradY,
        spineT,
        spinePerp,
      );
      if (hit) recordActiveCoord(box, x, y);
    }
  }
  const activeBounds: readonly [number, number, number, number] =
    box[2]! > box[0]! ? [box[0]!, box[1]!, box[2]!, box[3]!] : [0, 0, 0, 0];
  return { width, height, sdf, coverage, gradX, gradY, spineT, spinePerp, bounds: activeBounds };
};

/** Evaluates a compound SpriteMask into a full RasterizedSdf layer. */
export const rasterizePartMaskSdf = (
  mask: SpriteMask,
  width: number,
  height: number,
  atX: number,
  atY: number,
  scale: number,
  mirror: MirrorMode,
  clipField: Float32Array | null = null,
  inset = 0,
  feather = 0,
  scratch?: SdfScratchBuffers,
  retainSdf = false,
): RasterizedSdf => {
  const pad = Math.ceil(feather) + 4;
  const sw = mask.width * scale;
  const sh = mask.height * scale;
  const bounds: readonly [number, number, number, number] = [
    Math.max(0, Math.floor(atX - pad)),
    Math.max(0, Math.floor(atY - pad)),
    Math.min(width, Math.ceil(atX + sw + pad)),
    Math.min(height, Math.ceil(atY + sh + pad)),
  ];
  return rasterizeSdfLayer(
    (px, py) => evalMaskSdf(mask, px, py, atX, atY, scale, mirror),
    width,
    height,
    bounds,
    clipField,
    inset,
    feather,
    false,
    scratch,
    retainSdf,
  );
};
