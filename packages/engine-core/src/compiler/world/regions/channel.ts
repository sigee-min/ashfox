import { channelWidth, STREAM_FLOW_THRESHOLD_M2 } from '../../../math/channels';
import { nearestSection } from '../../../math/terrainMask';
import { projectSegment } from '../../../math/terrainAxis';
import { hashCoords } from './coords';
import type { CatchmentSummary, NormalizedTerrain } from './types';

type Point = { x: number; z: number; level: number; sea: boolean; fixed?: boolean };
export type Reach = { a: Point; b: Point; flow: number; mouth: number };
export type Station = readonly [number, number, number, number];
export type Channel = { flow: number; mouth: number; stations: Station[] };

type Grid = Omit<CatchmentSummary, 'channels' | 'channelReach'>;

export function streams(s: Grid, terrain: NormalizedTerrain) {
  const point = (i: number) => ({
    x: s.originX + (i % s.nx) * s.stepBlocks,
    z: s.originZ + Math.floor(i / s.nx) * s.stepBlocks,
    level: s.levelTicks[i]!,
    sea: !!s.isSea[i],
  });
  const reaches = new Map<number, Reach>();
  const outlets = new Map<number, number>();
  for (let i = 0; i < s.parent.length; i++) {
    const p = s.parent[i]!;
    if (p < 0 || s.isSea[i]) continue;
    const lake = s.lakeRoot[i]! >= 0;
    const flow = s.flowM2[lake ? p : i]!;
    if (flow < STREAM_FLOW_THRESHOLD_M2) continue;
    if (lake) {
      const prev = outlets.get(p);
      if (s.lakeRoot[p]! >= 0 || (prev !== undefined && s.flowM2[prev]! >= s.flowM2[i]!)) continue;
      if (prev !== undefined) reaches.delete(prev);
      outlets.set(p, i);
    }
    reaches.set(i, { a: point(i), b: { ...point(p), fixed: lake }, mouth: s.mouths[p]!, flow });
  }
  return curveChannels(s, reaches, terrain);
}

function separation(a: Reach, b: Reach) {
  const gap = (p: Point, r: Reach) => projectSegment(r.a, r.b, p.x, p.z).distance;
  return Math.min(gap(a.a, b), gap(a.b, b), gap(b.a, a), gap(b.b, a));
}

// Nonincident flood edges cannot cross. Reserve half their free distance
// for each bend, including the two voxel staircases and both wet radii.
function clearance(s: Grid, reaches: Map<number, Reach>, terrain: NormalizedTerrain) {
  const protectedSources = terrain.sources?.filter((q) => q.weight && q.dry) ?? [];
  const bins = new Map<string, Reach[]>();
  const width = (r: Reach) => channelWidth(s, r.flow);
  const span = 3 * s.stepBlocks + Math.ceil(s.riverWidths[2]! / s.blockMeters);
  for (const r of reaches.values()) {
    const k = Math.floor(r.a.x / span) + ',' + Math.floor(r.a.z / span);
    const bin = bins.get(k) ?? [];
    bin.push(r);
    bins.set(k, bin);
  }
  function limit(r: Reach, other: Reach) {
    const distance = separation(r, other);
    const gap = distance - (width(r) + width(other)) / 2;
    // Shared endpoints and already overlapping disks along the same river
    // make up one footprint. A bend must never close a dry gap.
    return distance && (gap > 0 || r.mouth !== other.mouth) ? (gap - 3) / 2 : Infinity;
  }
  return (r: Reach) => {
    let room = s.stepBlocks * 0.34;
    // A disk covering the chord also covers every sample before bending.
    for (const source of protectedSources) {
      const x = (r.a.x + r.b.x + 1) / 2,
        z = (r.a.z + r.b.z + 1) / 2;
      const gap = -nearestSection(source.ring, source.bins, x, z, true).distance;
      room = Math.min(room, gap - (Math.hypot(r.a.x - r.b.x, r.a.z - r.b.z) + width(r)) / 2 - 1.5);
    }
    const x = Math.floor(r.a.x / span),
      z = Math.floor(r.a.z / span);
    for (let i = x - 1; i <= x + 1; i++)
      for (let j = z - 1; j <= z + 1; j++) {
        for (const other of bins.get(i + ',' + j) ?? []) {
          room = Math.min(room, limit(r, other));
        }
      }
    return Math.max(0, room);
  };
}

type Knot = { fixed?: boolean; incoming: Point[]; next?: Point; room: number };
function control(p: Point, k: Knot, seed: number) {
  const prev = k.incoming[0],
    next = k.next;
  const noise = (salt: number) => hashCoords(seed, p.x, p.z, salt) / 0x80000000 - 1;
  const factor = p.sea ? 0.39 : noise(67) * 0.14;
  if (k.fixed || !prev || !next || k.incoming.length !== 1)
    return { x: p.x, z: p.z, dx: 0, dz: 0, factor };
  const dx = (next.x - prev.x) / 6,
    dz = (next.z - prev.z) / 6;
  const len = Math.hypot(dx, dz) || 1;
  const offset = k.room * noise(79);
  return { x: p.x - (dz * offset) / len, z: p.z + (dx * offset) / len, dx, dz, factor };
}

export function curveChannels(s: Grid, reaches: Map<number, Reach>, terrain: NormalizedTerrain) {
  const available = clearance(s, reaches, terrain);
  const knots = new Map<string, Knot>();
  const knot = (p: Point) => {
    const key = p.x + ',' + p.z;
    let k = knots.get(key);
    if (!k) {
      k = { incoming: [], room: Infinity };
      knots.set(key, k);
    }
    return k;
  };
  const limits = new Map<Reach, number>();
  for (const r of reaches.values()) {
    const a = knot(r.a),
      b = knot(r.b);
    a.next = r.b;
    b.incoming.push(r.a);
    if (r.b.fixed) b.fixed = true;
    const room = available(r);
    const bend = Math.min(room * 0.75, 1 / s.blockMeters + channelWidth(s, r.flow) * 0.8);
    a.room = Math.min(a.room, bend);
    b.room = Math.min(b.room, bend);
    limits.set(r, room);
  }
  const channels = new Map<number, Channel>();
  let channelReach = 0;
  for (const [id, r] of reaches) {
    const width = channelWidth(s, r.flow);
    const a = control(r.a, knot(r.a), s.seed),
      b = control(r.b, knot(r.b), s.seed);
    const room = limits.get(r)!;
    const stations: Station[] = [];
    const bow =
      Math.min(room, width * 0.8 + 1 / s.blockMeters) *
      (hashCoords(s.seed, r.a.z, r.a.x, 135) / 0x80000000 - 1);
    const length = Math.hypot(r.b.x - r.a.x, r.b.z - r.a.z);
    for (let j = 0; j <= 6; j++) {
      const t = j / 6,
        u = 1 - t;
      const x = r.a.x * u + r.b.x * t,
        z = r.a.z * u + r.b.z * t;
      const cubic = (start: number, end: number, d: number, e: number) =>
        start * u * u * (1 + 2 * t) + end * t * t * (1 + 2 * u) + 3 * t * u * (u * d - t * e);
      const bend = (16 * t * t * u * u * bow) / length;
      const dx = cubic(a.x, b.x, a.dx, b.dx) - x - (r.b.z - r.a.z) * bend,
        dz = cubic(a.z, b.z, a.dz, b.dz) - z + (r.b.x - r.a.x) * bend;
      const spread = Math.min(room * 0.25, (width * (a.factor * u + b.factor * t)) / 2);
      const radius = width / 2 + spread;
      const shift = Math.min(1, (room - Math.max(0, spread)) / (Math.hypot(dx, dz) || 1));
      channelReach = Math.max(channelReach, Math.ceil(radius + Math.hypot(dx, dz) * shift));
      stations.push([
        x + dx * shift,
        z + dz * shift,
        Math.ceil(r.a.level + (r.b.level - r.a.level) * t),
        radius * 2,
      ]);
    }
    channels.set(id, { stations, mouth: r.mouth, flow: r.flow });
  }
  return { channels, channelReach };
}
