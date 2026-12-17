import type { PlannedVillage, Xz } from './contract';
import { isPointInPlacement } from '../footprint';
import { nearbyStreetPlacements } from './clearance';

type Entry = PlannedVillage['entries'][number];
type Hits = (a: Xz, b: Xz) => boolean;
const PADDING = 0.4;
const samplesHit = (a: Xz, b: Xz, contains: (x: number, z: number) => boolean): boolean => {
  for (let s = 1; s <= 6; s++) {
    const t = s / 7;
    if (contains(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)) return true;
  }
  return false;
};

const hitsBox =
  (box: Entry['placement']): Hits =>
  (a, b) =>
    samplesHit(a, b, (x, z) => isPointInPlacement(box, x, z, PADDING));

export const doorObstructions = (entries: PlannedVillage['entries']): Hits => {
  const occupied = (x: number, z: number) => {
    const point: Xz = [x, z];
    return nearbyStreetPlacements(entries, point, point, PADDING).some(({ value }) =>
      isPointInPlacement(value.placement, x, z, PADDING),
    );
  };
  return (a, b) => samplesHit(a, b, occupied);
};

const obstructionScore = (distance: number, self: Hits, blocked: Hits, door: Xz, pt: Xz) => {
  // A self-hit also incurs the all-buildings penalty. Preserve addition order.
  if (self(door, pt)) return distance + 500 + 250;
  return blocked(door, pt) ? distance + 250 : distance;
};

interface Sample {
  readonly point: Xz;
  readonly ordinal: number;
}
interface Branch extends Sample {
  readonly axis: 0 | 1;
  readonly left: Branch | null;
  readonly right: Branch | null;
}

const partition = (samples: Sample[]): Branch | null => {
  if (!samples.length) return null;
  let minX = Infinity,
    maxX = -Infinity,
    minZ = Infinity,
    maxZ = -Infinity;
  for (const {
    point: [x, z],
  } of samples) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  const axis = maxX - minX >= maxZ - minZ ? 0 : 1;
  samples.sort((a, b) => a.point[axis] - b.point[axis]);
  const mid = Math.floor(samples.length / 2);
  return {
    ...samples[mid]!,
    axis,
    left: partition(samples.slice(0, mid)),
    right: partition(samples.slice(mid + 1)),
  };
};

interface Search {
  readonly door: Xz;
  readonly self: Hits;
  readonly blocked: Hits;
  target: Xz;
  score: number;
  order: number;
}

const search = (node: Branch | null, query: Search): void => {
  if (!node) return;
  const { point, axis, left, right, ordinal } = node;
  const { door, self, blocked } = query;
  const delta = door[axis] - point[axis];
  search(delta < 0 ? left : right, query);
  if (Math.abs(delta) > query.score) return;
  const distance = Math.hypot(door[0] - point[0], door[1] - point[1]);
  if (distance <= query.score) {
    const cost = obstructionScore(distance, self, blocked, door, point);
    if (cost < query.score || (cost === query.score && ordinal < query.order)) {
      query.target = point;
      query.score = cost;
      query.order = ordinal;
    }
  }
  if (Math.abs(delta) <= query.score) search(delta < 0 ? right : left, query);
};

/** One spatial index per village. Penalties are nonnegative, so a split plane
 * bounds the far side's score. Equal scores still need the original graph order. */
export const indexStreetPoints = (village: PlannedVillage) => {
  const samples: Sample[] = [];
  for (const edge of village.streetGraph.edges) {
    for (const point of edge.points) samples.push({ point, ordinal: samples.length });
  }
  const root = partition(samples);
  return (entry: Entry, blocked: Hits) => {
    const query: Search = {
      door: entry.doorThreshold,
      self: hitsBox(entry.placement),
      blocked,
      target: village.plazaCenter,
      score: Infinity,
      order: Infinity,
    };
    search(root, query);
    return { target: query.target, score: query.score };
  };
};

export const buildDoorWaypoints = (
  target: Xz,
  door: Xz,
  entry: Entry,
  blocked: Hits,
): readonly Xz[] => {
  const itarget: Xz = [Math.round(target[0]), Math.round(target[1])];
  const idoor: Xz = [Math.round(door[0]), Math.round(door[1])];
  const rad = (entry.placement.facingDeg * Math.PI) / 180;
  const [fx, fz] = [Math.round(Math.sin(rad)), Math.round(Math.cos(rad))];
  const doorOut: Xz = [idoor[0] + fx, idoor[1] + fz];
  const waypoints: Xz[] = [itarget];
  const self = hitsBox(entry.placement);
  if (self(itarget, doorOut)) {
    const [rx, rz] = [fz, -fx];
    const hw = Math.ceil(entry.placement.footprint[0] * 0.5) + 3;
    const hd = Math.ceil(entry.placement.footprint[1] * 0.5) + 3;
    const side =
      (itarget[0] - entry.placement.position[0]) * rx +
        (itarget[1] - entry.placement.position[2]) * rz >=
      0
        ? 1
        : -1;
    waypoints.push([
      Math.round(entry.placement.position[0] + rx * side * hw + fx * hd),
      Math.round(entry.placement.position[2] + rz * side * hw + fz * hd),
    ]);
  }
  const last = waypoints[waypoints.length - 1]!;
  if (last[0] !== doorOut[0] && last[1] !== doorOut[1]) {
    const elbowA: Xz = [doorOut[0], last[1]];
    const elbowB: Xz = [last[0], doorOut[1]];
    const hits = (elbow: Xz, test: Hits) => test(last, elbow) || test(elbow, doorOut);
    const cost = (elbow: Xz) => Number(hits(elbow, self)) * 2 + Number(hits(elbow, blocked));
    waypoints.push(cost(elbowA) <= cost(elbowB) ? elbowA : elbowB);
  }
  if (Math.hypot(doorOut[0] - last[0], doorOut[1] - last[1]) >= 1) waypoints.push(doorOut);
  waypoints.push(idoor);
  return waypoints;
};
