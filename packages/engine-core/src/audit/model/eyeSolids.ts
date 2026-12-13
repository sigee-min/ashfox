import { dot3 } from '../../math/vec3';
import type { Vec3 } from '../../model/identity';
import type { AuditObb } from './primObb';
import { indexRanges } from './eyeBounds';

interface Entry {
  readonly box: AuditObb;
  readonly order: number;
}
type Query = { readonly point: Vec3; radius: number } | { readonly plane: AuditObb };
type Distance = (point: Vec3, box: AuditObb) => number;

// Project the bounds onto the same axes as the exact corner test. Intersecting
// a world-space prism instead could reject overlapping projected intervals.
const overlaps = (
  axis: Vec3,
  center: Vec3,
  low: readonly number[],
  high: readonly number[],
  min: number,
  max: number,
) => {
  let start = 0,
    end = 0;
  for (const i of [0, 1, 2] as const) {
    const a = (low[i]! - center[i]) * axis[i],
      b = (high[i]! - center[i]) * axis[i];
    start += Math.min(a, b);
    end += Math.max(a, b);
  }
  return start <= max && end >= min;
};

export const OCCLUSION_NEAR = 0.18;
export const OCCLUSION_FAR = 6;
const intersects = (query: Query, low: readonly number[], high: readonly number[]) => {
  if ('plane' in query) {
    const { ax, ay, az, center, half } = query.plane;
    return (
      overlaps(ax, center, low, high, -half[0], half[0]) &&
      overlaps(ay, center, low, high, -half[1], half[1]) &&
      overlaps(az, center, low, high, OCCLUSION_NEAR, OCCLUSION_FAR)
    );
  }
  let squared = 0;
  for (const i of [0, 1, 2] as const) {
    const x = query.point[i];
    const pad =
      1e-8 * Math.max(1, Math.abs(x), Math.abs(low[i]!), Math.abs(high[i]!), query.radius);
    const gap = Math.max(0, low[i]! - x - pad, x - high[i]! - pad);
    squared += gap * gap;
  }
  return squared <= query.radius * query.radius;
};

// Nonuniform parent scales may shear the basis. Its world bounds then
// need not bound the distance computed by independent axis projections.
const orthogonal = ({ ax, ay, az }: AuditObb) =>
  Math.abs(dot3(ax, ay)) < 1e-10 &&
  Math.abs(dot3(ax, az)) < 1e-10 &&
  Math.abs(dot3(ay, az)) < 1e-10 &&
  [ax, ay, az].every((axis) => Math.abs(dot3(axis, axis) - 1) < 1e-10);

const preferredSupport = (entry: Entry, best: Entry) =>
  entry.box.volume > best.box.volume ||
  (entry.box.volume === best.box.volume && entry.order < best.order);

const solidVisitor = (solids: readonly AuditObb[]) => {
  const entries: Entry[] = [],
    skewed: Entry[] = [];
  solids.forEach((box, order) => (orthogonal(box) ? entries : skewed).push({ box, order }));
  const visit = indexRanges<Entry, Query>(
    entries,
    ([0, 1, 2] as const).map((i) => [(e) => e.box.aabbMin[i], (e) => e.box.aabbMax[i], 1] as const),
    intersects,
    (q, i) => ('point' in q ? q.point[i]! : q.plane.center[i]!),
  );
  const each = (query: Query, accept: (entry: Entry) => void) => {
    visit(query, (item) => {
      accept(item);
      return false;
    });
    skewed.forEach(accept);
  };
  return each;
};

export const indexSolids = (solids: readonly AuditObb[]) => {
  const each = solidVisitor(solids);
  const nearest = (point: Vec3, distance: Distance) => {
    let best: Entry | undefined;
    const query = { point, radius: Infinity };
    each(query, (entry) => {
      const d = distance(point, entry.box);
      if (!best || d < query.radius || (d === query.radius && entry.order < best.order)) {
        best = entry;
        query.radius = d;
      }
    });
    return best && { solid: best.box, dist: query.radius };
  };
  const support = (point: Vec3, distance: Distance) => {
    let best: Entry | undefined;
    const radius = 0.5;
    each({ point, radius }, (entry) => {
      if (best && !preferredSupport(entry, best)) return;
      if (distance(point, entry.box) <= radius) best = entry;
    });
    return best?.box;
  };
  const candidates = (plane: AuditObb) => {
    const hits: Entry[] = [];
    each({ plane }, (entry) => hits.push(entry));
    return hits.sort((a, b) => a.order - b.order).map((entry) => entry.box);
  };
  return { nearest, support, candidates, empty: solids.length === 0 };
};
export type SolidIndex = ReturnType<typeof indexSolids>;
