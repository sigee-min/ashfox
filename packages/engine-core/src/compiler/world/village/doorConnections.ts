import type { PlannedVillage, Xz } from './contract';
import { isPointInPlacement } from '../footprint';
import { indexPlacements } from '../placementIndex';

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
  const at = indexPlacements(entries, PADDING);
  const occupied = (x: number, z: number) => at(x, z) !== undefined;
  return (a, b) => samplesHit(a, b, occupied);
};

const obstructionScore = (distance: number, self: Hits, blocked: Hits, door: Xz, pt: Xz) => {
  // A self-hit also incurs the all-buildings penalty. Preserve addition order.
  if (self(door, pt)) return distance + 500 + 250;
  return blocked(door, pt) ? distance + 250 : distance;
};

export const nearestStreetPoint = (
  village: PlannedVillage,
  door: Xz,
  box: Entry['placement'],
  blocked: Hits,
): Xz => {
  const self = hitsBox(box);
  let best = village.plazaCenter;
  let bestScore = Infinity;
  for (const edge of village.streetGraph.edges) {
    for (const pt of edge.points) {
      const distance = Math.hypot(door[0] - pt[0], door[1] - pt[1]);
      if (distance >= bestScore) continue;
      const d = obstructionScore(distance, self, blocked, door, pt);
      if (d < bestScore) {
        bestScore = d;
        best = pt;
      }
    }
  }
  return best;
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
