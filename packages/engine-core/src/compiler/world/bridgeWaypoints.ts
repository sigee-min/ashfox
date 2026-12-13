import { clamp01 } from '@ashfox/internal-contracts';
import type { RoadSpline } from './astar';
import type { RoadBridgeZone } from './roadGrade';
import type { Xz } from './roadWaypoints';
import type { WorldXzBounds } from './spatialBins';

type Bridge = Pick<RoadBridgeZone, 'x' | 'z' | 'width'>;
type Range = WorldXzBounds & { readonly start: number } & (
    { readonly left: null } | { readonly left: Range; readonly right: Range }
  );

// Keep the earliest segment in each direction. Reversing the projection can
// round its distance differently, so both directions participate in the search.
const segmentRanges = (points: readonly Xz[]): Range[] => {
  const seen = new Set<string>();
  const leaves: Range[] = [];
  const count = Math.max(1, points.length - 1);
  for (let start = 0; start < count; start++) {
    const [x, z] = points[start]!;
    const [bx, bz] = points[start + 1] ?? points[start]!;
    const key = `${x},${z},${bx},${bz}`;
    if (seen.has(key)) continue;
    seen.add(key);
    leaves.push({
      start,
      left: null,
      minX: Math.min(x, bx),
      maxX: Math.max(x, bx),
      minZ: Math.min(z, bz),
      maxZ: Math.max(z, bz),
    });
  }
  return leaves;
};

const buildRange = (leaves: readonly Range[], start: number, end: number): Range => {
  if (end - start === 1) return leaves[start]!;
  const mid = Math.floor((start + end) / 2);
  const left = buildRange(leaves, start, mid);
  const right = buildRange(leaves, mid, end);
  return {
    start: left.start,
    left,
    right,
    minX: Math.min(left.minX, right.minX),
    maxX: Math.max(left.maxX, right.maxX),
    minZ: Math.min(left.minZ, right.minZ),
    maxZ: Math.max(left.maxZ, right.maxZ),
  };
};

const lowerBound = ({ x, z }: Bridge, b: Range) =>
  Math.hypot(Math.max(0, b.minX - x, x - b.maxX), Math.max(0, b.minZ - z, z - b.maxZ));

const project = (points: readonly Xz[], segment: number, { x, z }: Bridge) => {
  const a = points[segment]!;
  const b = points[segment + 1] ?? a;
  const dx = b[0] - a[0],
    dz = b[1] - a[1];
  const length2 = dx * dx + dz * dz;
  const t = length2 === 0 ? 0 : clamp01(((x - a[0]) * dx + (z - a[1]) * dz) / length2);
  const distance = Math.hypot(x - (a[0] + t * dx), z - (a[1] + t * dz));
  return { distance, segment, t };
};

const nearest = (points: readonly Xz[], root: Range, bridge: Bridge) => {
  let best = { distance: Infinity, segment: Infinity, t: 0 };
  const visit = (node: Range, bound: number): void => {
    if (bound > best.distance || (bound === best.distance && node.start >= best.segment)) return;
    if (!node.left) {
      const hit = project(points, node.start, bridge);
      if (
        hit.distance < best.distance ||
        (hit.distance === best.distance && hit.segment < best.segment)
      )
        best = hit;
      return;
    }
    const l = lowerBound(bridge, node.left),
      r = lowerBound(bridge, node.right);
    if (l <= r) {
      visit(node.left, l);
      visit(node.right, r);
    } else {
      visit(node.right, r);
      visit(node.left, l);
    }
  };
  visit(root, 0);
  return best;
};

interface Miss {
  readonly segment: number;
  readonly t: number;
  readonly point: Xz;
}

/** Order ties by centre so declaration order never changes the retry route. */
export const insertMissedBridgeWaypoints = (
  { pts2d, legEnds }: RoadSpline,
  waypoints: readonly Xz[],
  bridges: readonly Bridge[],
): Xz[] | null => {
  if (!bridges.length || !pts2d.length) return null;
  const leaves = segmentRanges(pts2d);
  const root = buildRange(leaves, 0, leaves.length);
  const misses: Miss[] = [];
  for (const bridge of bridges) {
    const { distance, segment, t } = nearest(pts2d, root, bridge);
    if (distance > Math.max(2, bridge.width * 0.4))
      misses.push({ segment, t, point: [bridge.x, bridge.z] });
  }
  if (!misses.length) return null;
  misses.sort(
    (a, b) =>
      a.segment - b.segment || a.t - b.t || a.point[0] - b.point[0] || a.point[1] - b.point[1],
  );
  const out: Xz[] = [waypoints[0]!];
  let cursor = 0;
  for (let i = 0; i < legEnds.length; i++) {
    const end = legEnds[i]!;
    while (cursor < misses.length && (misses[cursor]!.segment < end || i === legEnds.length - 1)) {
      out.push(misses[cursor++]!.point);
    }
    out.push(waypoints[i + 1]!);
  }
  return out;
};
