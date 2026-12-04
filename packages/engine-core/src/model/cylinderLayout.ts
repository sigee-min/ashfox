import { normalize3 } from '../math/vec3';
import { faceLocalToWeight, faceTexelToLocal } from './faceTexel';
import type { Vec2, Vec3 } from './identity';
import type { CubeFaceDirection } from './scene';

/**
 * The single cylinder chart layout. A cylinder is charted in its own frame, where frame `y`
 * runs along `axis` and frame `(x, z)` is the ring plane `(r cos a, r sin a)`. The chart is a
 * box net of {@link cylinderChartBox}: `up`/`down` are the end caps (projected onto the cap
 * square) and each barrel direction's segments span that face rect's full width. Texture
 * usage, canonical lowering, primitive UVs and the painter all derive from this module.
 */
export interface CylinderLayoutShape {
  readonly origin: Vec3;
  readonly radius: number;
  readonly radiusTop: number;
  readonly height: number;
  readonly sides: number;
  readonly axis: 'x' | 'y' | 'z';
}

type BarrelDirection = 'north' | 'south' | 'east' | 'west';

const TAU = Math.PI * 2;
const BARREL_CENTER: Readonly<Record<BarrelDirection, number>> = {
  east: 0,
  south: Math.PI * 0.5,
  west: Math.PI,
  north: Math.PI * 1.5,
};

/** Integer chart box `[diameter, height, diameter]` in the cylinder frame. */
export const cylinderChartBox = (
  radius: number,
  radiusTop: number,
  height: number,
): readonly [number, number, number] => {
  const diameter = Math.max(1, Math.ceil(Math.max(radius, radiusTop) * 2));
  return [diameter, Math.max(1, Math.ceil(height)), diameter];
};

/** Map a cylinder-frame vector to the node's local axes (a proper rotation for every axis). */
export const cylinderFrameToLocal = (axis: CylinderLayoutShape['axis'], frame: Vec3): Vec3 => {
  if (axis === 'y') return [frame[0], frame[1], frame[2]];
  if (axis === 'x') return [frame[1], frame[2], frame[0]];
  return [frame[2], frame[0], frame[1]];
};

/** Barrel face direction owning segment `index` (by its mid angle). */
export const cylinderSegmentDirection = (sides: number, index: number): BarrelDirection => {
  const mid = ((index + 0.5) / sides) * TAU;
  const norm = ((mid % TAU) + TAU) % TAU;
  if (norm < Math.PI * 0.25 || norm >= Math.PI * 1.75) return 'east';
  if (norm < Math.PI * 0.75) return 'south';
  if (norm < Math.PI * 1.25) return 'west';
  return 'north';
};

const relativeAngle = (angle: number, center: number): number => {
  let value = angle - center;
  while (value <= -Math.PI) value += TAU;
  while (value > Math.PI) value -= TAU;
  return value;
};

/** Angular span `[lo, hi]`, relative to the direction centre, of that direction's segments. */
const barrelSpan = (sides: number, direction: BarrelDirection): readonly [number, number] => {
  const center = BARREL_CENTER[direction];
  const half = Math.PI / sides;
  let lo = Infinity;
  let hi = -Infinity;
  for (let index = 0; index < sides; index += 1) {
    if (cylinderSegmentDirection(sides, index) !== direction) continue;
    const mid = relativeAngle(((index + 0.5) / sides) * TAU, center);
    lo = Math.min(lo, mid - half);
    hi = Math.max(hi, mid + half);
  }
  return [lo, hi];
};

/** Face-rect `s` weight of ring `angle` on barrel `direction`; `s` grows as the angle falls,
 * which is left-to-right seen from outside, matching the cube face frame. */
export const cylinderBarrelS = (
  sides: number,
  direction: BarrelDirection,
  angle: number,
): number => {
  const [lo, hi] = barrelSpan(sides, direction);
  const value = (hi - relativeAngle(angle, BARREL_CENTER[direction])) / (hi - lo);
  return Math.min(1, Math.max(0, value));
};

/** Cap projection box in the cylinder frame. */
const cylinderCapBox = (
  shape: Pick<CylinderLayoutShape, 'radius' | 'radiusTop' | 'height'>,
): readonly [Vec3, Vec3] => {
  const r = Math.max(shape.radius, shape.radiusTop);
  return [
    [-r, 0, -r],
    [r, shape.height, r],
  ];
};

/** Face-rect weight of a cap vertex given in the cylinder frame. */
export const cylinderCapWeight = (
  shape: Pick<CylinderLayoutShape, 'radius' | 'radiusTop' | 'height'>,
  direction: 'up' | 'down',
  frame: Vec3,
): Vec2 => {
  const [from, to] = cylinderCapBox(shape);
  return faceLocalToWeight(direction, from, to, frame);
};

/** Map a normalized face-rect weight `(s, t)` on a cylinder chart face to its local surface
 * point and outward normal (node-local, before the node transform). */
export const cylinderTexelToLocal = (
  shape: CylinderLayoutShape,
  direction: CubeFaceDirection,
  s: number,
  t: number,
): Readonly<{ readonly point: Vec3; readonly normal: Vec3 }> => {
  let frame: Vec3;
  let normal: Vec3;
  if (direction === 'up' || direction === 'down') {
    const [from, to] = cylinderCapBox(shape);
    frame = faceTexelToLocal(direction, from, to, s, t);
    normal = [0, direction === 'up' ? 1 : -1, 0];
  } else {
    const [lo, hi] = barrelSpan(shape.sides, direction);
    const angle = BARREL_CENTER[direction] + hi - s * (hi - lo);
    const along = (1 - t) * shape.height;
    const ratio = shape.height > 0 ? along / shape.height : 0;
    const radius = shape.radius + (shape.radiusTop - shape.radius) * ratio;
    const c = Math.cos(angle);
    const n = Math.sin(angle);
    frame = [radius * c, along, radius * n];
    const slope = shape.height > 0 ? (shape.radius - shape.radiusTop) / shape.height : 0;
    normal = normalize3([c, slope, n], 1e-8, [c, 0, n]);
  }
  const local = cylinderFrameToLocal(shape.axis, frame);
  return {
    point: [shape.origin[0] + local[0], shape.origin[1] + local[1], shape.origin[2] + local[2]],
    normal: cylinderFrameToLocal(shape.axis, normal),
  };
};
