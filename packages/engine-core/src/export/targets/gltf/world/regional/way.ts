/** Sparse proof over the authored paving. It needs neighbours across tile boundaries,
 * including those which have not yet reached a worker. */
import type { RegionalPlan } from '../../../../../compiler/world/regional';
import { normalizeTerrain } from '../../../../../compiler/world/regions';

export const isWay = (surface: string): boolean =>
  ['street', 'plaza', 'crossing', 'junction', 'walk'].includes(surface);

interface Point {
  x: number;
  z: number;
  y: number;
  deck: boolean;
}
interface Bin {
  x: number;
  z: number;
  points: Point[];
  height: number;
}
const key = (x: number, z: number) => `${x},${z}`;
const directions = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
] as const;
const parent = (p: Pick<Point, 'x' | 'z'>, width: number) =>
  key(Math.floor(p.x / width), Math.floor(p.z / width));

/** A column can contract one connected piece only. Record the actual contacts on its four sides. */
const contacts = (bin: Bin, plan: Map<string, Point>, width: number) => {
  const first = bin.points[0]!;
  const seen = new Set([first]);
  const joins = new Set<string>();
  for (const p of seen) {
    if (p.deck !== first.deck) return;
    for (const [dx, dz] of directions) {
      const q = plan.get(key(p.x + dx, p.z + dz));
      if (!q || Math.abs(q.y - p.y) > 1) continue;
      const to = parent(q, width);
      if (to === key(bin.x, bin.z)) seen.add(q);
      else joins.add(to);
    }
  }
  return seen.size === bin.points.length ? joins : undefined;
};

interface Edge {
  normal: number;
  x: number;
  z: number;
  dx: number;
  dz: number;
  y: number;
}

const edges = (
  x: number,
  z: number,
  y: number,
  width: number,
  grid: ReadonlyMap<string, unknown>,
) => {
  const out: Edge[] = [];
  for (const [dx, dz] of directions) {
    if (grid.has(key(x + dx, z + dz))) continue;
    out.push({
      normal: dx + 2 * dz,
      x: (x + Number(dx > 0)) * width,
      z: (z + Number(dz > 0)) * width,
      dx: Math.abs(dz) * width,
      dz: Math.abs(dx) * width,
      y: y / 2,
    });
  }
  return out;
};

/** Both endpoints of a segment within r of a second segment put its entire length
 * within r by convexity. Split a long side so its ends can match distinct edges. */
const distance = (from: Edge, to: Edge[]) => {
  let bound = 0;
  const pieces = Math.min(4, from.dx + from.dz);
  for (let i = 0; i < pieces; i++) {
    const x = from.x + (i * from.dx) / pieces,
      z = from.z + (i * from.dz) / pieces;
    let best = Infinity;
    for (const b of to) {
      if (b.normal === -from.normal) continue;
      const dx = Math.max(0, b.x - x, x + from.dx / pieces - b.x - b.dx);
      const dz = Math.max(0, b.z - z, z + from.dz / pieces - b.z - b.dz);
      best = Math.min(best, Math.hypot(dx, dz, from.y - b.y));
    }
    bound = Math.max(bound, best);
  }
  return bound;
};

const preservesContacts = (
  bin: Bin,
  bins: Map<string, Bin>,
  plan: Map<string, Point>,
  width: number,
  side: number,
) => {
  const joins = contacts(bin, plan, width);
  if (!joins) return false;
  for (const [dx, dz] of directions) {
    const k = key(bin.x + dx, bin.z + dz);
    const other = bins.get(k);
    if (other && (!joins.has(k) || Math.abs(other.height - bin.height) > width)) return false;
  }
  // At a mixed-level seam the other tile may still have single-block columns.
  // Every one that touches the expanded face must have met the original paving.
  for (const [dx, dz] of directions) {
    const other = bins.get(key(bin.x + dx, bin.z + dz));
    if (!other || parent(other, side) === parent(bin, side)) continue;
    for (const p of other.points) {
      const x = p.x - dx,
        z = p.z - dz;
      if (Math.floor(x / width) !== bin.x || Math.floor(z / width) !== bin.z) continue;
      const q = plan.get(key(x, z));
      if (!q || Math.abs(p.y - q.y) > 1 || Math.abs(p.y - bin.height) > width) return false;
    }
  }
  return true;
};

/** The bound is relative to the original plan in both directions, including
 * the ends of a bend which may now fall in an adjacent column. */
const displacement = (
  bin: Bin,
  bins: Map<string, Bin>,
  plan: Map<string, Point>,
  width: number,
  side: number,
) => {
  if (!preservesContacts(bin, bins, plan, width, side)) return -1;
  const original = bin.points.flatMap((p) => edges(p.x, p.z, p.y, 1, plan));
  const reduced = edges(bin.x, bin.z, bin.height, width, bins);
  let error = 0;
  for (const e of reduced) error = Math.max(error, distance(e, original));
  const nearby = [...reduced];
  if (original.length)
    for (let x = bin.x - 1; x <= bin.x + 1; x++)
      for (let z = bin.z - 1; z <= bin.z + 1; z++) {
        const other = bins.get(key(x, z));
        if (other && other !== bin && parent(other, side) === parent(bin, side))
          nearby.push(...edges(x, z, other.height, width, bins));
      }
  for (const e of original) error = Math.max(error, distance(e, nearby));
  return Math.ceil(error);
};

/** The same upper median as the terrain reducer. Ineligible children invalidate
 * their ancestors. Positive bounds are retained even when this step rounds back. */
const groupColumns = (
  previous: Bin[],
  errors: Map<string, number>,
  level: number,
  side: number,
) => {
  const bins = new Map<string, Bin>();
  const heights = new Map<string, number[]>();
  for (const child of previous) {
    const id = parent(child, 2);
    if (!bins.has(id)) {
      bins.set(id, {
        x: Math.floor(child.x / 2),
        z: Math.floor(child.z / 2),
        points: [],
        height: 0,
      });
      heights.set(id, []);
    }
    for (const p of child.points) bins.get(id)!.points.push(p);
    heights.get(id)!.push(child.height);
    const inherited = errors.get(`${level - 1}/${parent(child, side)}`) ?? 0;
    const tile = `${level}/${parent(child, side * 2)}`;
    const prior = errors.get(tile) ?? 0;
    errors.set(tile, prior < 0 || inherited < 0 ? -1 : Math.max(prior, inherited));
  }
  for (const [id, values] of heights)
    bins.get(id)!.height = values.sort((a, b) => a - b)[values.length >> 1]!;
  return bins;
};

export const wayErrors = (world: RegionalPlan, levels: number) => {
  const side = normalizeTerrain(world.terrain).tileBlocks;
  const plan = new Map<string, Point>();
  for (const zone of world.zones)
    for (const { x, z, y, surface } of zone.ground) {
      const deck = surface === 'bridge';
      if (deck || isWay(surface)) plan.set(key(x, z), { x, z, y, deck });
    }
  const errors = new Map<string, number>();
  let previous = [...plan.values()].map((p) => ({ x: p.x, z: p.z, points: [p], height: p.y }));
  for (let level = 1; level <= levels; level++) {
    const width = 2 ** level;
    const bins = groupColumns(previous, errors, level, side);
    previous = [...bins.values()];
    for (const bin of previous) {
      const tile = `${level}/${parent(bin, side)}`;
      const prior = errors.get(tile)!;
      if (prior < 0) continue;
      const edge = displacement(bin, bins, plan, width, side);
      errors.set(tile, edge < 0 || edge > width ? -1 : Math.max(prior, edge));
    }
  }
  return (level: number, x: number, z: number) => errors.get(`${level}/${key(x, z)}`) ?? 0;
};
