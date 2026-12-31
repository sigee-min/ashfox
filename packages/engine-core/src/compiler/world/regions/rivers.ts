import { walkSpan, STREAM_FLOW_THRESHOLD_M2 } from '../../../math/channels';
import { capsuleRow, ringRow } from '../../../math/terrainMask';
import { projectSegment } from '../../../math/terrainAxis';
import { dryAt } from './fields';
import { evalSquareRim, type SquareState } from './contour';
import {
  WATER_LAKE,
  WATER_OCEAN,
  WATER_NONE,
  type DrainageGrid,
  type TerrainWork,
  type NormalizedTerrain,
  type River,
  type Channel,
  type Station,
} from './types';

type Point = River['points'][number];
type Lookup = (x: number, z: number) => Wet | undefined;
type Wet = Point & {
  river: River;
  segment: number;
  distance: number;
  axis: number;
  depth: number;
  mouth: number;
};
export class RiverError extends Error {
  constructor(
    readonly river: River,
    reason: string,
    readonly index = river.points.length - 1,
  ) {
    super(`River "${river.name}" at point ${index + 1} ${reason}.`);
  }
}

function downstream(rivers: readonly River[]) {
  const pending = new Map(rivers.map((r) => [r.name, r]));
  const ordered: River[] = [];
  for (const river of rivers) {
    const chain: River[] = [];
    let next: River | undefined = river;
    while (next && pending.has(next.name)) {
      pending.delete(next.name);
      chain.push(next);
      next = next.receiver ? pending.get(next.receiver) : undefined;
    }
    ordered.push(...chain.reverse());
  }
  return ordered;
}

function outlet(s: DrainageGrid, r: River, at: Lookup) {
  const { x, z, level } = r.points.at(-1)!;
  if (r.outlet === 'river') {
    const hit = at(x, z);
    if (!hit || hit.river.name !== r.receiver || hit.level !== level)
      throw new RiverError(r, `needs a matching, acyclic wet receiver "${r.receiver}"`);
    return hit.mouth;
  }
  const state: SquareState = { kind: WATER_NONE, level: 0, root: -1, rim: 0 };
  evalSquareRim(s, x, z, state, () => Infinity);
  if (state.kind !== (r.outlet === 'sea' ? WATER_OCEAN : WATER_LAKE) || state.level !== level)
    throw new RiverError(r, `needs connected ${r.outlet} water at the declared level`);
  return state.root;
}

// One cell per step even at a diagonal corner. Give these cells priority over
// the shoulder of the adjacent segment, so a wide turn cannot move a control.
function corridor(
  r: River,
  i: number,
  visit: (x: number, z: number, distance: number, level: number, axis: number) => void,
  work?: TerrainWork,
) {
  const a = r.points[i - 1]!,
    b = r.points[i]!;
  const dx = b.x - a.x,
    dz = b.z - a.z;
  const axis = Math.abs(dx) >= Math.abs(dz) ? Math.sign(dx) : 2 * Math.sign(dz);
  const stamp = (x: number, z: number, centre = false) => {
    const { distance, t } = projectSegment(a, b, x, z);
    visit(x, z, centre ? -1 : distance, Math.round(a.level + (b.level - a.level) * t), axis);
  };
  work?.charge(1 + Math.abs(dx) + Math.abs(dz));
  walkSpan(a.x, a.z, b.x, b.z, (x, z) => stamp(x, z, true));
  if (r.width === 1) return;
  const radius = r.width / 2,
    shift = r.width % 2 ? 0 : 0.5;
  const first = Math.ceil(Math.min(a.z, b.z) - radius - shift),
    last = Math.floor(Math.max(a.z, b.z) + radius - shift);
  work?.charge(last - first + 1);
  for (let z = first; z <= last; z++) {
    const row = capsuleRow(a, b, radius, z + shift);
    if (!row) continue;
    const left = Math.ceil(row[0] - shift),
      right = Math.floor(row[1] - shift);
    work?.charge(right - left + 1);
    for (let x = left; x <= right; x++) stamp(x, z);
  }
}

function merge(w: Wet, prior: Wet) {
  const { river: r, segment: i } = w;
  if (prior.river === r) {
    if (Math.abs(prior.segment - i) > 1) throw new RiverError(r, 'crosses itself', i);
    if (w.distance === -1 && prior.distance === -1 && w.level !== prior.level)
      throw new RiverError(r, 'doubles back', i);
    return w.distance < prior.distance ? w : prior;
  }
  const end = r.points.at(-1)!;
  if (
    prior.river.name !== r.receiver ||
    i !== r.points.length - 1 ||
    Math.hypot(w.x - end.x, w.z - end.z) > r.width + prior.river.width
  )
    throw new RiverError(r, `crosses "${prior.river.name}" outside a junction`, i);
  if (w.distance < 0 && prior.distance < 0 && w.level !== prior.level)
    throw new RiverError(r, 'crosses the receiver at another level', i);
  if (w.distance < 0 && w.level < prior.level)
    throw new RiverError(r, 'rises into its receiver', i);
  const cell =
    w.distance < 0 && prior.distance >= 0 && (w.x !== end.x || w.z !== end.z) ? w : prior;
  cell.depth = Math.max(w.depth, prior.depth);
  return cell;
}

function excludeDry(
  t: NormalizedTerrain,
  s: DrainageGrid,
  cells: Map<number, Wet>,
  work?: TerrainWork,
) {
  const dry = t.sources?.filter((q) => q.dry && q.weight) ?? [];
  work?.charge(dry.length * cells.size);
  if (dry.length)
    for (const w of cells.values()) {
      for (const q of dry) {
        if (w.z < q.minZ || w.z >= q.maxZ || w.x < q.minX || w.x >= q.maxX) continue;
        work?.charge(q.ring.points.length);
        const inside = ringRow(q.ring, w.z + 0.5 - q.z).some(
          ([a, b]) => a <= w.x + 0.5 - q.x && b >= w.x + 0.5 - q.x,
        );
        if (inside && dryAt(t, w.x, w.z, s.seed, work))
          throw new RiverError(w.river, 'overlaps a dry exclusion', w.segment);
      }
    }
}
function waterway(s: DrainageGrid, t: NormalizedTerrain, work?: TerrainWork) {
  const cells = new Map<number, Wet>();
  const key = (x: number, z: number) => (z - s.originZ) * s.ocean.width + x - s.originX;
  const at = (x: number, z: number) =>
    x < s.originX || x >= s.originX + s.ocean.width ? undefined : cells.get(key(x, z));
  for (const river of downstream(t.rivers ?? [])) {
    const mouth = outlet(s, river, at);
    for (let segment = 1; segment < river.points.length; segment++) {
      corridor(
        river,
        segment,
        (x, z, distance, level, axis) => {
          if (
            x < s.originX ||
            z < s.originZ ||
            x >= s.originX + s.ocean.width ||
            z >= s.originZ + s.ocean.depth
          )
            throw new RiverError(river, 'extends outside the domain', segment);
          const k = key(x, z),
            prior = cells.get(k);
          if (!prior) work?.charge(1, 0, 0, 192 * (cells.size + 1));
          const next = { x, z, level, distance, axis, river, segment, mouth, depth: river.depth };
          cells.set(k, prior ? merge(next, prior) : next);
        },
        work,
      );
    }
  }
  excludeDry(t, s, cells, work);
  connectBeds(cells, at, work);
  return { cells, at };
}

function connectBeds(cells: Map<number, Wet>, at: Lookup, work?: TerrainWork) {
  // The higher bed must leave at least one wet tick in common at each step.
  work?.charge(4 * cells.size);
  for (const w of cells.values()) {
    const { x, z } = w;
    for (const n of [at(x - 1, z), at(x + 1, z), at(x, z - 1), at(x, z + 1)])
      if (n) w.depth = Math.max(w.depth, w.level - n.level + 1);
  }
}

// Stop at the first actual wet cell, using the exact staircase the tile stamps.
function join(channel: Channel, at: Lookup, work?: TerrainWork) {
  const { stations } = channel;
  const first = stations[0]!;
  if (at(Math.floor(first[0]), Math.floor(first[1]))) {
    stations.length = 0;
    return true;
  }
  for (let i = 1; i < stations.length; i++) {
    const a = stations[i - 1]!,
      b = stations[i]!;
    let hit: Wet | undefined;
    const x = Math.floor(a[0]),
      z = Math.floor(a[1]),
      u = Math.floor(b[0]),
      v = Math.floor(b[1]);
    work?.charge(1 + Math.abs(x - u) + Math.abs(z - v));
    walkSpan(x, z, u, v, (px, pz) => {
      hit = at(px, pz) ?? hit;
    });
    if (!hit) continue;
    channel.mouth = hit.mouth;
    stations.length = i;
    stations.push([hit.x, hit.z, hit.level, 1]);
    return true;
  }
  return false;
}

// Remove a diverted tail up to the first surviving tributary. Propagate the
// junction elevation back only where the original approach would climb.
function connect(s: DrainageGrid, generated: Map<number, Channel>, at: Lookup, work?: TerrainWork) {
  const diverted = new Set<number>();
  const upstream = new Map<number, number[]>();
  for (const [id, c] of generated) {
    const p = s.parent[id]!;
    if (join(c, at, work)) {
      diverted.add(id);
      if (!c.stations.length) generated.delete(id);
    } else {
      const list = upstream.get(p);
      if (list) list.push(id);
      else upstream.set(p, [id]);
    }
  }
  for (const id of diverted) {
    let p = s.parent[id]!;
    while (!upstream.get(p)?.length && generated.delete(p) && !diverted.has(p)) {
      const from = p;
      p = s.parent[p]!;
      upstream.set(
        p,
        upstream.get(p)!.filter((i) => i !== from),
      );
    }
  }
  gradeApproaches(generated, upstream, [...diverted]);
}

function gradeApproaches(
  generated: Map<number, Channel>,
  upstream: Map<number, number[]>,
  queue: number[],
) {
  for (const id of queue) {
    const reach = generated.get(id);
    if (!reach) continue;
    const level = reach.stations.at(-1)![2];
    for (const [i, [x, z, h, width]] of reach.stations.entries()) {
      if (h < level) reach.stations[i] = [x, z, level, width];
    }
    for (const from of upstream.get(id) ?? []) {
      const child = generated.get(from)!;
      const end = child.stations.at(-1)!;
      child.mouth = reach.mouth;
      child.stations[child.stations.length - 1] = [end[0], end[1], reach.stations[0]![2], end[3]];
      queue.push(from);
    }
  }
}

export function riverPlan(
  s: DrainageGrid,
  t: NormalizedTerrain,
  generated: Map<number, Channel>,
  work?: TerrainWork,
) {
  const { cells, at } = waterway(s, t, work);
  if (cells.size) {
    work?.charge(
      3 * generated.size + 3 * cells.size,
      0,
      0,
      cells.size * 192 + generated.size * 256,
    );
    connect(s, generated, at, work);
  }
  const channels = new Map<number, Channel[]>();
  const bin = (x: number, z: number) =>
    Math.floor((z - s.originZ) / s.stepBlocks) * s.nx + Math.floor((x - s.originX) / s.stepBlocks);
  const place = (id: number, c: Channel) => {
    const rows = channels.get(id);
    work?.charge(1, 0, 128 + c.stations.length * 96 + (rows ? 0 : 96), cells.size * 192);
    if (rows) rows.push(c);
    else channels.set(id, [c]);
  };
  // A generated anchor already lies at its bin origin.
  for (const [id, c] of generated) place(id, c);
  sections(cells, at, bin, place);
  return channels;
}

function sections(
  cells: Map<number, Wet>,
  at: Lookup,
  bin: (x: number, z: number) => number,
  place: (id: number, c: Channel) => void,
) {
  // Coalesce equal cross-sections within each bin. The common stamp, bank
  // and seam pass receives two stations even for a single wet cell.
  for (const w of cells.values()) {
    const id = bin(w.x, w.z);
    const same = (x: number) => {
      const other = at(x, w.z);
      return (
        other?.river === w.river &&
        other.level === w.level &&
        other.axis === w.axis &&
        other.depth === w.depth &&
        bin(x, w.z) === id
      );
    };
    if (same(w.x - 1)) continue;
    let end = w.x;
    while (same(end + 1)) end++;
    const point = (x: number): Station => [x, w.z, w.level, 1];
    place(id, {
      stations: [point(w.x), point(end)],
      mouth: w.mouth,
      flow: STREAM_FLOW_THRESHOLD_M2,
      depth: w.depth,
      axis: w.axis,
    });
  }
}
