import type { Pt2, RouteBlocked, SwitchbackOpts } from './roadDetour';
import { WorldSpatialBins } from './spatialBins';

const waypointReach = 2.5;
const distance = (a: Pt2, b: Pt2) => Math.hypot(a[0] - b[0], a[1] - b[1]);
interface Sample {
  readonly point: Pt2;
  readonly index: number;
}
const bounds = ([x, z]: Pt2, r: number) => ({ minX: x - r, maxX: x + r, minZ: z - r, maxZ: z + r });

const waypointLocks = (
  samples: WorldSpatialBins<Sample>,
  last: number,
  waypoints: readonly Pt2[],
) => {
  const locks = new Set<number>();
  for (let w = 1; w < waypoints.length - 1; w++) {
    const target = waypoints[w]!;
    let best = waypointReach;
    let match = -1;
    for (const { point, index } of samples.queryRadius(target[0], target[1], waypointReach)) {
      if (index === 0 || index === last) continue;
      const d = distance(point, target);
      // Later samples win exact ties in the ordered route.
      if (d <= best) {
        best = d;
        match = index;
      }
    }
    if (match > 0) locks.add(match);
  }
  return (_: Pt2, i: number) => locks.has(i);
};

const nearWaypoint = (waypoints: readonly Pt2[]) => {
  const bins = new WorldSpatialBins<Pt2>(waypointReach);
  for (const p of waypoints) bins.addPoint(p[0], p[1], p);
  return (p: Pt2) =>
    bins.findFirst(bounds(p, waypointReach), (w) => distance(p, w) <= waypointReach) !== undefined;
};

export interface RouteIndex {
  readonly anchored: (p: Pt2, i: number) => boolean;
  readonly accept: (out: readonly Pt2[]) => void;
  readonly excluding: (start: number, end: number, tail?: number) => RouteBlocked;
}

export const indexRoute = (pts: readonly Pt2[], opts: SwitchbackOpts): RouteIndex => {
  const gentle = opts.maxSlope < 0.3;
  const radius = opts.roadWidth * 1.4 + 2;
  const samples = new WorldSpatialBins<Sample>(Math.max(waypointReach, radius));
  pts.forEach((point, index) => samples.addPoint(point[0], point[1], { point, index }));
  const anchored = gentle
    ? waypointLocks(samples, pts.length - 1, opts.waypoints)
    : nearWaypoint(opts.waypoints);
  const prefix = new WorldSpatialBins<Pt2>(radius);
  let accepted = 0;
  const accept = (out: readonly Pt2[]) => {
    if (!gentle) return;
    while (accepted < out.length - 6) {
      const p = out[accepted++]!;
      prefix.addPoint(p[0], p[1], p);
    }
  };
  // Gentle routes protect the accepted prefix. Other routes retain the original geometry.
  const excluding = (start: number, end: number, tail = Infinity): RouteBlocked => {
    const before = gentle ? 0 : start - 20;
    const after = end + (gentle ? 6 : 20);
    const included = (index: number) =>
      index < before || index >= after || (index >= tail && index <= end);
    return (p, a, b) => {
      const nearby = bounds(p, radius);
      const collides = (o: Pt2) =>
        distance(o, p) < radius && distance(o, a) > radius + 4 && distance(o, b) > radius + 4;
      return (
        (gentle && prefix.findFirst(nearby, collides) !== undefined) ||
        samples.findFirst(nearby, ({ point, index }) => included(index) && collides(point)) !==
          undefined
      );
    };
  };
  return { anchored, accept, excluding };
};
