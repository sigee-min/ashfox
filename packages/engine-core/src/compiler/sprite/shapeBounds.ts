import type { MirrorMode, ShapeSpec } from '../../textures/shape/contract';
import { badgeHalfExtents } from '../../textures/shape/sdfBadge';
import { RETAINED_SDF_CUTOFF } from './shapes';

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
