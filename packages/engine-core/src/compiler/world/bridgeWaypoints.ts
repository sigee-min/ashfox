import { clamp01 } from '@ashfox/internal-contracts';
import type { RoadSpline } from './astar';
import type { RoadBridgeZone } from './roadGrade';
import type { Xz } from './roadWaypoints';

type Bridge = Pick<RoadBridgeZone, 'x' | 'z' | 'width'>;

const nearestSegment = (points: readonly Xz[], { x, z }: Bridge) => {
  let best = { distance: Infinity, segment: 0, t: 0 };
  const count = Math.max(1, points.length - 1);
  for (let segment = 0; segment < count; segment += 1) {
    const a = points[segment]!;
    const b = points[segment + 1] ?? a;
    const dx = b[0] - a[0];
    const dz = b[1] - a[1];
    const len2 = dx * dx + dz * dz;
    const t = len2 === 0 ? 0 : clamp01(((x - a[0]) * dx + (z - a[1]) * dz) / len2);
    const distance = Math.hypot(x - (a[0] + t * dx), z - (a[1] + t * dz));
    if (distance < best.distance) best = { distance, segment, t };
  }
  return best;
};

/** Order ties by centre so declaration order never changes the retry route. */
export const insertMissedBridgeWaypoints = (
  { pts2d, legEnds }: RoadSpline,
  waypoints: readonly Xz[],
  bridges: readonly Bridge[],
): Xz[] | null => {
  if (!bridges.length || !pts2d.length) return null;
  const misses: { readonly segment: number; readonly t: number; readonly point: Xz }[] = [];
  for (const bridge of bridges) {
    const { distance, segment, t } = nearestSegment(pts2d, bridge);
    if (distance > Math.max(2, bridge.width * 0.4)) {
      misses.push({ segment, t, point: [bridge.x, bridge.z] });
    }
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
