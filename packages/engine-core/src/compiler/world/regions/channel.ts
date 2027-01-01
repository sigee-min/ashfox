import { riverPlan } from './rivers';
import { channelWidth, STREAM_FLOW_THRESHOLD_M2 } from '../../../math/channels';
import { nearestSection } from '../../../math/terrainMask';
import { projectSegment } from '../../../math/terrainAxis';
import { hash2d } from '../../../math/noise';
import type { TerrainWork, DrainageGrid, NormalizedTerrain, Channel, Station } from './types';

type Point = { x: number; z: number; level: number; sea: boolean; fixed?: boolean };
export type Reach = { a: Point; b: Point; flow: number; mouth: number };

// The exterior keeps compact cubic controls and samples them only for the visible ring.
// Each endpoint takes seven doubles (grid x/z, level, control x/z and tangent x/z).
// A negative flow marks an outlet into the sea. Only the downstream point can be sea.
const STEPS = 6;
export const CHANNEL_SIZE = 17;

export function channelAt(s: DrainageGrid, data: Float64Array, offset: number): Channel {
  const stations: Station[] = [];
  sampleCurve(s, data, offset, stations);
  const flow = Math.abs(data[offset + 15]!);
  return {
    stations,
    mouth: data[offset + 14]!,
    flow,
    depth: Math.ceil(Math.sqrt(channelWidth(s, flow))),
  };
}

export function streams(s: DrainageGrid, terrain: NormalizedTerrain, work?: TerrainWork) {
  const point = (i: number) => ({
    x: s.originX + (i % s.nx) * s.stepBlocks,
    z: s.originZ + Math.floor(i / s.nx) * s.stepBlocks,
    level: s.levelTicks[i]!,
    sea: !!s.isSea[i],
  });
  const reaches = new Map<number, Reach>();
  const outlets = new Map<number, number>();
  // Declared water offers no flood edge, so the plan holds the authored rivers alone.
  const edges = terrain.waterPolicy ? 0 : s.parent.length;
  for (let i = 0; i < edges; i++) {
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
  const { curves, channelReach } = curveChannels(s, [...reaches.values()], terrain, work);
  const generated = new Map<number, Channel>();
  work?.charge(reaches.size, 0, 0, reaches.size * 1024);
  let offset = 0;
  for (const id of reaches.keys()) {
    generated.set(id, channelAt(s, curves, offset));
    offset += CHANNEL_SIZE;
  }
  return { channels: riverPlan(s, terrain, generated, work), channelReach };
}

function separation(a: Reach, b: Reach) {
  const gap = (p: Point, r: Reach) => projectSegment(r.a, r.b, p.x, p.z).distance;
  return Math.min(gap(a.a, b), gap(a.b, b), gap(b.a, a), gap(b.b, a));
}

export const binSpan = (s: DrainageGrid) =>
  3 * s.stepBlocks + Math.ceil(s.riverWidths[2]! / s.blockMeters);

// Nonincident flood edges cannot cross. Reserve half their free distance
// for each bend, including the two voxel staircases and both wet radii.
function clearance(s: DrainageGrid, reaches: readonly Reach[], terrain: NormalizedTerrain) {
  const protectedSources = terrain.sources?.filter((q) => q.weight && q.dry) ?? [];
  const bins = new Map<string, Reach[]>();
  const width = (r: Reach) => channelWidth(s, r.flow);
  const span = binSpan(s);
  for (const r of reaches) {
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
      const gap = -nearestSection(source.ring, x - source.x, z - source.z).distance;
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

type Knot = { fixed?: boolean; incoming: number; prev?: Point; next?: Point; room: number };
function control(p: Point, k: Knot, seed: number) {
  const prev = k.prev,
    next = k.next;
  const noise = (salt: number) => 2 * hash2d(p.x, p.z, seed ^ salt) - 1;

  if (k.fixed || !prev || !next || k.incoming !== 1) return { x: p.x, z: p.z, dx: 0, dz: 0 };
  const dx = (next.x - prev.x) / 6,
    dz = (next.z - prev.z) / 6;
  const len = Math.hypot(dx, dz) || 1;
  const offset = k.room * noise(79);
  return { x: p.x - (dz * offset) / len, z: p.z + (dx * offset) / len, dx, dz };
}

export function curveChannels(
  s: DrainageGrid,
  reaches: readonly Reach[],
  terrain: NormalizedTerrain,
  work?: TerrainWork,
  first = 0,
  end = reaches.length,
) {
  // Clearance bins, reach records, endpoint knots and per-reach limits are live for one pass.
  const size = (end - first) * CHANNEL_SIZE;
  work?.charge(reaches.length, 0, size * Float64Array.BYTES_PER_ELEMENT, reaches.length * 768);
  const curves = new Float64Array(size);
  const available = clearance(s, reaches, terrain);
  const knots = new Map<string, Knot>();
  const knot = (p: Point) => {
    const key = p.x + ',' + p.z;
    let k = knots.get(key);
    if (!k) {
      k = { incoming: 0, room: Infinity };
      knots.set(key, k);
    }
    return k;
  };
  const limits = new Float64Array(reaches.length);
  for (const [i, r] of reaches.entries()) {
    const a = knot(r.a),
      b = knot(r.b);
    a.next = r.b;
    b.incoming++;
    b.prev = r.a;
    if (r.b.fixed) b.fixed = true;
    const room = available(r);
    const bend = Math.min(room * 0.75, 1 / s.blockMeters + channelWidth(s, r.flow) * 0.8);
    a.room = Math.min(a.room, bend);
    b.room = Math.min(b.room, bend);
    limits[i] = room;
  }
  let channelReach = 0;
  for (let i = first; i < end; i++) {
    const r = reaches[i]!;
    const a = control(r.a, knot(r.a), s.seed),
      b = control(r.b, knot(r.b), s.seed);
    const offset = (i - first) * CHANNEL_SIZE;
    curves.set(
      [
        r.a.x,
        r.a.z,
        r.a.level,
        a.x,
        a.z,
        a.dx,
        a.dz,
        r.b.x,
        r.b.z,
        r.b.level,
        b.x,
        b.z,
        b.dx,
        b.dz,
        r.mouth,
        r.b.sea ? -r.flow : r.flow,
        limits[i]!,
      ],
      offset,
    );
    channelReach = Math.max(channelReach, sampleCurve(s, curves, offset));
  }
  return { curves, channelReach };
}

function sampleCurve(s: DrainageGrid, data: Float64Array, o: number, stations?: Station[]) {
  const ax = data[o]!,
    az = data[o + 1]!,
    levelA = data[o + 2]!;
  const bx = data[o + 7]!,
    bz = data[o + 8]!,
    levelB = data[o + 9]!;
  const flow = data[o + 15]!,
    room = data[o + 16]!,
    sea = flow < 0;
  const width = channelWidth(s, Math.abs(flow));
  const factorA = (2 * hash2d(ax, az, s.seed ^ 67) - 1) * 0.14;
  const factorB = sea ? 0.62 : (2 * hash2d(bx, bz, s.seed ^ 67) - 1) * 0.14;
  let channelReach = 0;
  const bow =
    Math.min(room, width * 0.8 + 1 / s.blockMeters) * (2 * hash2d(ax, az, s.seed ^ 135) - 1);
  const length = Math.hypot(bx - ax, bz - az);
  for (let j = 0; j <= STEPS; j++) {
    const t = j / STEPS,
      u = 1 - t;
    const x = ax * u + bx * t,
      z = az * u + bz * t;
    const cubic = (start: number, end: number, d: number, e: number) =>
      start * u * u * (1 + 2 * t) + end * t * t * (1 + 2 * u) + 3 * t * u * (u * d - t * e);
    const bend = (16 * t * t * u * u * bow) / length;
    const dx =
        cubic(data[o + 3]!, data[o + 10]!, data[o + 5]!, data[o + 12]!) - x - (bz - az) * bend,
      dz = cubic(data[o + 4]!, data[o + 11]!, data[o + 6]!, data[o + 13]!) - z + (bx - ax) * bend;
    const spread = Math.min(
      room * (sea ? 0.25 + 0.75 * t : 0.25),
      (width * (factorA * u + factorB * t)) / 2,
    );
    const radius = width / 2 + spread;
    const shift = Math.min(1, (room - Math.max(0, spread)) / (Math.hypot(dx, dz) || 1));
    channelReach = Math.max(channelReach, Math.ceil(radius + Math.hypot(dx, dz) * shift));
    stations?.push([
      x + dx * shift,
      z + dz * shift,
      Math.ceil(levelA + (levelB - levelA) * t),
      radius * 2,
    ]);
  }
  return channelReach;
}
