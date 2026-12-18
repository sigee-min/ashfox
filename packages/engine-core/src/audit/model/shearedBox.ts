import { round2 } from '@ashfox/internal-contracts';
import { add3, cross3, dot3, length3, scale3, sub3 } from '../../math/vec3';
import type { Vec3 } from '../../model/identity';
import type { AuditObb } from './geometry';

const obbRadius = (obb: AuditObb, axis: Vec3): number =>
  obb.half[0] * Math.abs(dot3(obb.ax, axis)) +
  obb.half[1] * Math.abs(dot3(obb.ay, axis)) +
  obb.half[2] * Math.abs(dot3(obb.az, axis));

const obbAxisVec = (obb: AuditObb, index: number): Vec3 =>
  index === 0 ? obb.ax : index === 1 ? obb.ay : obb.az;

/** Unnormalized face normal of a (possibly sheared) affine box: cross product of the two face edge directions. */
const obbFaceNormal = (obb: AuditObb, index: number): Vec3 => {
  const u = obbAxisVec(obb, (index + 1) % 3);
  const v = obbAxisVec(obb, (index + 2) % 3);
  return cross3(u, v);
};

/** Signed projection overlap in world units, i.e. negative for a separating axis. */
const minAxisOverlap = (
  a: AuditObb,
  b: AuditObb,
  delta: Vec3,
  axis: Vec3,
  best: number,
): number => {
  const len = length3(axis);
  if (len === 0) return best;
  const depth = (obbRadius(a, axis) + obbRadius(b, axis) - Math.abs(dot3(delta, axis))) / len;
  return Math.min(best, depth);
};

const minCrossOverlap = (
  a: AuditObb,
  b: AuditObb,
  delta: Vec3,
  best: number,
  cutoff: number,
): number => {
  let overlap = best;
  for (let i = 0; i < 3; i += 1) {
    const u = obbAxisVec(a, i);
    for (let j = 0; j < 3; j += 1) {
      const v = obbAxisVec(b, j);
      overlap = minAxisOverlap(a, b, delta, cross3(u, v), overlap);
      if (overlap < cutoff) return overlap;
    }
  }
  return overlap;
};

const minSatOverlap = (a: AuditObb, b: AuditObb, delta: Vec3, cutoff: number): number => {
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    best = minAxisOverlap(a, b, delta, obbFaceNormal(a, i), best);
    if (best < cutoff) return best;
    best = minAxisOverlap(a, b, delta, obbFaceNormal(b, i), best);
    if (best < cutoff) return best;
  }
  return minCrossOverlap(a, b, delta, best, cutoff);
};

/** Exact 15-axis SAT penetration depth between two affine boxes (parallelepipeds) in world units (0 when separated). */
export const obbPenetrationDepth = (a: AuditObb, b: AuditObb): number => {
  if (
    a.aabbMax[0] <= b.aabbMin[0] ||
    b.aabbMax[0] <= a.aabbMin[0] ||
    a.aabbMax[1] <= b.aabbMin[1] ||
    b.aabbMax[1] <= a.aabbMin[1] ||
    a.aabbMax[2] <= b.aabbMin[2] ||
    b.aabbMax[2] <= a.aabbMin[2]
  ) {
    return 0;
  }
  const minOverlap = minSatOverlap(a, b, sub3(b.center, a.center), 0);
  return Number.isFinite(minOverlap) ? Math.max(0, minOverlap) : 0;
};

/** Minimum world-space translation along a face axis that separates `moving` from `obstacle`. */
export const obbSeparationDelta = (
  moving: AuditObb,
  obstacle: AuditObb,
  fallbackDepth: number,
): readonly [number, number, number] => {
  const delta = sub3(moving.center, obstacle.center);
  const axes: readonly Vec3[] = [
    moving.ax,
    moving.ay,
    moving.az,
    obstacle.ax,
    obstacle.ay,
    obstacle.az,
  ];
  let bestAxis: Vec3 = [1, 0, 0];
  let bestOverlap = Infinity;
  for (const ax of axes) {
    const overlap = obbRadius(moving, ax) + obbRadius(obstacle, ax) - Math.abs(dot3(delta, ax));
    if (overlap > 0 && overlap < bestOverlap) {
      bestOverlap = overlap;
      bestAxis = ax;
    }
  }
  const sign = dot3(delta, bestAxis) >= 0 ? 1 : -1;
  const step = Number.isFinite(bestOverlap) ? bestOverlap : fallbackDepth;
  return [
    round2(bestAxis[0] * sign * step),
    round2(bestAxis[1] * sign * step),
    round2(bestAxis[2] * sign * step),
  ];
};

const halfEdges = (obb: AuditObb): readonly Vec3[] => [
  scale3(obb.ax, obb.half[0]),
  scale3(obb.ay, obb.half[1]),
  scale3(obb.az, obb.half[2]),
];

/** Distance to the segment [-edge, edge], tested without taking a square root. */
const segmentWithin = (delta: Vec3, edge: Vec3, marginSq: number): boolean => {
  const lenSq = dot3(edge, edge);
  const t = lenSq > 0 ? Math.max(-1, Math.min(1, dot3(delta, edge) / lenSq)) : 0;
  const residual = sub3(delta, scale3(edge, t));
  return dot3(residual, residual) <= marginSq;
};

/** Distance to the parallelogram spanned by two centered half-edges. */
const parallelogramWithin = (delta: Vec3, u: Vec3, v: Vec3, marginSq: number): boolean => {
  const normal = cross3(u, v);
  const normalSq = dot3(normal, normal);
  if (normalSq > 0) {
    const height = dot3(delta, normal);
    if (height * height > marginSq * normalSq) return false;
    // Coordinates of the orthogonal projection in the sheared basis.
    const s = dot3(cross3(delta, v), normal);
    const t = dot3(cross3(u, delta), normal);
    if (Math.abs(s) <= normalSq && Math.abs(t) <= normalSq) return true;
  }
  // Outside the face (or a degenerate face), the nearest point lies on an edge.
  return (
    segmentWithin(sub3(delta, u), v, marginSq) ||
    segmentWithin(add3(delta, u), v, marginSq) ||
    segmentWithin(sub3(delta, v), u, marginSq) ||
    segmentWithin(add3(delta, v), u, marginSq)
  );
};

const offsetByFixedEdges = (delta: Vec3, fixed: readonly Vec3[], mask: number): Vec3 =>
  fixed.reduce((d, edge, k) => ((mask & (1 << k)) === 0 ? sub3(d, edge) : add3(d, edge)), delta);

/**
 * The Minkowski difference of two affine boxes is a six-generator zonotope.
 * For disjoint boxes, its nearest point to the center delta lies on a boundary
 * face: at most two independent generators need be free, with the others
 * fixed at an endpoint. Enumerate these parallelograms, including edges and
 * vertices, to resolve Euclidean gaps that SAT projection bounds alone cannot.
 */
const separatedWithin = (a: AuditObb, b: AuditObb, delta: Vec3, margin: number): boolean => {
  const edges = [...halfEdges(a), ...halfEdges(b)];
  const marginSq = margin * margin;
  for (let i = 0; i < edges.length; i += 1) {
    for (let j = i + 1; j < edges.length; j += 1) {
      const fixed = edges.filter((_, k) => k !== i && k !== j);
      for (let mask = 0; mask < 1 << fixed.length; mask += 1) {
        const offset = offsetByFixedEdges(delta, fixed, mask);
        if (parallelogramWithin(offset, edges[i]!, edges[j]!, marginSq)) return true;
      }
    }
  }
  return false;
};

/** True when the closed affine boxes overlap or their Euclidean world-space gap is within margin. */
export const obbsTouchWithin = (a: AuditObb, b: AuditObb, margin: number): boolean => {
  if (
    a.aabbMax[0] + margin < b.aabbMin[0] ||
    b.aabbMax[0] + margin < a.aabbMin[0] ||
    a.aabbMax[1] + margin < b.aabbMin[1] ||
    b.aabbMax[1] + margin < a.aabbMin[1] ||
    a.aabbMax[2] + margin < b.aabbMin[2] ||
    b.aabbMax[2] + margin < a.aabbMin[2]
  ) {
    return false;
  }
  const delta = sub3(b.center, a.center);
  // An isotropic margin bounds the gap along every unit SAT axis equally.
  // It is necessary but not sufficient for diagonal (edge/vertex) separation.
  const overlap = minSatOverlap(a, b, delta, -margin);
  if (overlap < -margin) return false;
  return overlap >= 0 || separatedWithin(a, b, delta, margin);
};
