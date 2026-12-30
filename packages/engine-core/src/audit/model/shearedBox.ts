import { round2 } from '@ashfox/internal-contracts';
import { aabbDisjoint, type ObbBasis } from '../../math/obb';
import { add3, cross3, dot3, scale3, sub3 } from '../../math/vec3';
import type { Vec3 } from '../../model/identity';

// Project directly onto the separating axis without allocating a normal
// for every face and edge pair.
const obbRadius = (obb: ObbBasis, x: number, y: number, z: number): number => {
  const radius = (v: Vec3) => Math.abs(v[0] * x + v[1] * y + v[2] * z);
  return obb.half[0] * radius(obb.ax) + obb.half[1] * radius(obb.ay) + obb.half[2] * radius(obb.az);
};
const obbAxisVec = (obb: ObbBasis, index: number): Vec3 =>
  index === 0 ? obb.ax : index === 1 ? obb.ay : obb.az;

const minAxisOverlap = (
  a: ObbBasis,
  b: ObbBasis,
  delta: Vec3,
  u: Vec3,
  v: Vec3,
  best: number,
  margin?: number,
): number => {
  const x = u[1] * v[2] - u[2] * v[1],
    y = u[2] * v[0] - u[0] * v[2],
    z = u[0] * v[1] - u[1] * v[0];
  const depth =
    obbRadius(a, x, y, z) +
    obbRadius(b, x, y, z) -
    Math.abs(delta[0] * x + delta[1] * y + delta[2] * z);
  // A zero-margin contact only needs the sign. A degenerate axis
  // contributes zero and can never separate the two boxes.
  if (margin === 0) return Math.min(best, depth);
  const len = Math.hypot(x, y, z);
  return len === 0 ? best : Math.min(best, depth / len);
};

const minSatOverlap = (a: ObbBasis, b: ObbBasis, delta: Vec3, margin?: number): number => {
  const cutoff = -(margin ?? 0);
  let best = Infinity;
  for (let i = 0; i < 3; i += 1) {
    const j = (i + 1) % 3,
      k = (i + 2) % 3;
    best = minAxisOverlap(a, b, delta, obbAxisVec(a, j), obbAxisVec(a, k), best, margin);
    if (best < cutoff) return best;
    best = minAxisOverlap(a, b, delta, obbAxisVec(b, j), obbAxisVec(b, k), best, margin);
    if (best < cutoff) return best;
  }
  for (let i = 0; i < 3; i += 1) {
    const u = obbAxisVec(a, i);
    for (let j = 0; j < 3; j += 1) {
      best = minAxisOverlap(a, b, delta, u, obbAxisVec(b, j), best, margin);
      if (best < cutoff) return best;
    }
  }
  return best;
};

/** Exact 15-axis SAT penetration depth between two affine boxes (parallelepipeds) in world units (0 when separated). */
export const obbPenetrationDepth = (a: ObbBasis, b: ObbBasis): number => {
  if (aabbDisjoint(a, b)) return 0;
  const minOverlap = minSatOverlap(a, b, sub3(b.center, a.center));
  return Number.isFinite(minOverlap) ? Math.max(0, minOverlap) : 0;
};

/** Minimum world-space translation along a face axis that separates `moving` from `obstacle`. */
export const obbSeparationDelta = (
  moving: ObbBasis,
  obstacle: ObbBasis,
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
    const overlap =
      obbRadius(moving, ...ax) + obbRadius(obstacle, ...ax) - Math.abs(dot3(delta, ax));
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

const halfEdges = (obb: ObbBasis): readonly Vec3[] => [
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
const separatedWithin = (a: ObbBasis, b: ObbBasis, delta: Vec3, margin: number): boolean => {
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
export const obbsTouchWithin = (a: ObbBasis, b: ObbBasis, margin: number): boolean => {
  if (aabbDisjoint(a, b, margin)) return false;
  const delta = sub3(b.center, a.center);
  // An isotropic margin bounds the gap along every unit SAT axis equally.
  // It is necessary but not sufficient for diagonal (edge/vertex) separation.
  const overlap = minSatOverlap(a, b, delta, margin);
  if (overlap < -margin) return false;
  return overlap >= 0 || separatedWithin(a, b, delta, margin);
};
