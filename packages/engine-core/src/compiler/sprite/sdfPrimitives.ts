import { clamp01 } from '@ashfox/internal-contracts';
import type { Point } from '../../project/sprite/contract';

export const SEGMENT_EPSILON_SQ = 1e-8;

interface Rotation2D {
  readonly rotated: boolean;
  readonly cos: number;
  readonly sin: number;
}

const IDENTITY_ROTATION: Rotation2D = Object.freeze({ rotated: false, cos: 1, sin: 0 });

/** Precomputes rotation trig for transforming world offsets into local shape space by `-deg`. */
export const prepareRotation = (deg: number): Rotation2D => {
  if (!deg) return IDENTITY_ROTATION;
  const rad = (-deg * Math.PI) / 180;
  return Object.freeze({ rotated: true, cos: Math.cos(rad), sin: Math.sin(rad) });
};

/** Evaluates signed distance to an axis-aligned rounded box with half-extents `(hx, hy)`. */
export const sdRoundedBox = (
  px: number,
  py: number,
  hx: number,
  hy: number,
  radius = 0,
): number => {
  const dx = Math.abs(px) - hx + radius;
  const dy = Math.abs(py) - hy + radius;
  return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
};

/** Projects `(px, py)` onto segment `(ax, ay) -> (ax + dx, ay + dy)` with clamped parameter `t`. */
export const segmentProjectionT = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  dx: number,
  dy: number,
  lenSq: number,
): number => (lenSq > SEGMENT_EPSILON_SQ ? clamp01(((px - ax) * dx + (py - ay) * dy) / lenSq) : 0);

/** Computes squared Euclidean distance from `(px, py)` to line segment `(ax, ay)-(bx, by)`. */
export const segmentDistSq = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number => {
  const dx = bx - ax;
  const dy = by - ay;
  const t = segmentProjectionT(px, py, ax, ay, dx, dy, dx * dx + dy * dy);
  const ex = px - (ax + t * dx);
  const ey = py - (ay + t * dy);
  return ex * ex + ey * ey;
};

/** Computes Euclidean distance from `(px, py)` to line segment `(ax, ay)-(bx, by)`. */
export const sdSegment = (
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number => Math.sqrt(segmentDistSq(px, py, ax, ay, bx, by));

/** Evaluates signed distance to a closed 2D polygon with optional corner rounding `radius`. */
export const sdPolygon = (px: number, py: number, pts: readonly Point[], radius = 0): number => {
  let minSq = 1e12;
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i]!;
    const [xj, yj] = pts[j]!;
    const dSq = segmentDistSq(px, py, xi, yi, xj, yj);
    if (dSq < minSq) minSq = dSq;
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi) {
      inside = !inside;
    }
  }
  return (inside ? -1 : 1) * Math.sqrt(minSq) - radius;
};
