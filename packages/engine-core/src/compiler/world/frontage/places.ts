/**
 * Where houses can stand, and which of those still wanted a stretch of street would open. The
 * ground is marked once for each footprint; what streets and counted houses take of it is kept up
 * as the network grows. This ranks stretches only: the lot solver decides what stands.
 */
import { CARDINALS, crossOffsets, gridIndex, inGrid, sideOf } from './grid';
import type {
  Bounds2,
  Cardinal,
  Cell2,
  FootprintEnvelope,
  LotRequest,
  StreetClass,
  UsableGrid,
} from './types';

/** The footprints of one shape still wanted beside a street, as they stand to it. */
export interface House {
  readonly requestIds: readonly string[];
  /** Cells along the street and away from it, with the walks round it. */
  readonly span: number;
  readonly depth: number;
  /** Half-block ticks the ground under it may differ from its pad. */
  readonly plinth: number;
  /** Least cells between the street and the house that its walk takes. */
  readonly yard: number;
  /** Cells kept clear beside it, as the zone's cover asks. */
  readonly gap: number;
  readonly count: number;
  readonly front?: string;
  /** It stands across the bank: partly on water. */
  readonly shore: boolean;
}

/** Ground that is spoken for, and how many of each house are still to be found a place. */
export interface Claims {
  readonly wanted: number[];
  /** The house that found no place at the last solve: a street takes it before any other. */
  readonly missing?: number;
  /** Cells of streets and of counted houses. */
  readonly held: Uint8Array;
}

export interface Opening {
  /** Which house, by index, and the ground it would keep from others. */
  readonly house: number;
  readonly at: Bounds2;
}

/** A footprint with `gap` cells more at both its sides, seen from a street towards `dir`. */
export const spaced = (at: Bounds2, gap: number, dir: Cardinal): Bounds2 =>
  dir.dx !== 0
    ? { ...at, minZ: at.minZ - gap, maxZ: at.maxZ + gap }
    : { ...at, minX: at.minX - gap, maxX: at.maxX + gap };

export interface Places {
  readonly houses: readonly House[];
  /** The houses a street of this class along `line` would open for `pathId`, none twice. */
  readonly open: (
    claims: Claims,
    line: readonly Cell2[],
    street: StreetClass,
    pathId: string,
  ) => Opening[];
  /** Street cells before the free places, from which a house on each could be reached. */
  readonly fronts: (claims: Claims, street: StreetClass) => Cell2[];
}

export const housesOf = (
  placements: readonly LotRequest[],
  width: number,
  walkWidth: number,
  cover: number,
): House[] => {
  const shapes = new Map<string, House>();
  for (const { sourceId, count, front, footprint: fp, support = 'land' } of placements) {
    if (support === 'water') continue;
    const deep = fp.face.dz !== 0 ? fp.sizeZ : fp.sizeX;
    const yard = fp.doors.length > 0 ? walkWidth : 0;
    // A door elsewhere than the front walks round the house, down one side and behind it.
    const turned = (d: Cardinal) => d.dx !== fp.face.dx || d.dz !== fp.face.dz;
    const round = fp.doors.some((door) => turned(door.outward)) ? walkWidth : 0;
    const [span, depth] = [fp.sizeX + fp.sizeZ - deep + round, deep + round];
    const gap = Math.round((span - round) * (1 / cover - 1));
    const { plinth } = fp;
    const key = `${span} ${depth} ${plinth} ${yard} ${gap} ${support} ${front ?? ''}`;
    const known = shapes.get(key);
    shapes.set(key, {
      requestIds: [...(known?.requestIds ?? []), sourceId],
      span,
      depth,
      plinth,
      yard,
      gap,
      count: (known?.count ?? 0) + count,
      shore: support === 'shore',
      ...(front ? { front } : {}),
    });
  }
  // With no house asked, a street is worth the ground as deep as itself that it opens.
  if (shapes.size === 0) {
    const open = { plinth: 0, yard: 0, gap: 0 };
    const ground = { requestIds: [], span: width, depth: width, ...open };
    return [{ ...ground, count: Infinity, shore: false }];
  }
  // The largest find a place first: the small fit where they cannot.
  return [...shapes.values()].sort((a, b) => b.span * b.depth - a.span * a.depth);
};

/** Sums over every rectangle of a grid in constant time. */
const summed = (grid: UsableGrid, value: (i: number) => number) => {
  const row = grid.sizeX + 1;
  const sum = new Int32Array(row * (grid.sizeZ + 1));
  for (let z = 0; z < grid.sizeZ; z += 1) {
    for (let x = 0, run = 0; x < grid.sizeX; x += 1) {
      run += value(z * grid.sizeX + x);
      sum[(z + 1) * row + x + 1] = sum[z * row + x + 1]! + run;
    }
  }
  return (b: Bounds2): number => {
    const [x0, z0] = [b.minX - grid.minX, b.minZ - grid.minZ];
    const [x1, z1] = [b.maxX - grid.minX + 1, b.maxZ - grid.minZ + 1];
    return sum[z1 * row + x1]! - sum[z0 * row + x1]! - sum[z1 * row + x0]! + sum[z0 * row + x0]!;
  };
};

const inside = (grid: UsableGrid, b: Bounds2): boolean =>
  inGrid(grid, b.minX, b.minZ) && inGrid(grid, b.maxX, b.maxZ);

/** The greatest of each window of `size` cells along one axis. */
const widest = (grid: UsableGrid, values: Int32Array, size: number, step: number): Int32Array => {
  const out = Int32Array.from(values);
  const along = step === 1 ? grid.sizeX : grid.sizeZ;
  for (let i = 0; i < values.length; i += 1) {
    const at = step === 1 ? i % grid.sizeX : Math.floor(i / grid.sizeX);
    for (let k = 1; k < size && at + k < along; k += 1)
      out[i] = Math.max(out[i]!, values[i + k * step]!);
  }
  return out;
};

/**
 * Whether a footprint of `w` by `h` cells with its least corner on a cell can stand there: dry
 * and usable ground that one level pad can take within the plinth.
 */
const standing = (grid: UsableGrid, plinth: number, w: number, h: number): Uint8Array => {
  const box = (values: Int32Array) => widest(grid, widest(grid, values, w, 1), h, grid.sizeX);
  const high = box(grid.heightTicks);
  const low = box(grid.heightTicks.map((v) => -v));
  const dry = summed(grid, (i) => (grid.water[i] === 0 && grid.usable[i] === 1 ? 1 : 0));
  const out = new Uint8Array(high.length);
  for (let i = 0; i < out.length; i += 1) {
    const [minX, minZ] = [grid.minX + (i % grid.sizeX), grid.minZ + Math.floor(i / grid.sizeX)];
    const at = { minX, minZ, maxX: minX + w - 1, maxZ: minZ + h - 1 };
    const flat = high[i]! + low[i]! <= 2 * plinth;
    out[i] = inside(grid, at) && dry(at) === w * h && flat ? 1 : 0;
  }
  return out;
};

/**
 * Every place of a footprint of `w` by `h` cells on the zone's ground, by what bars it: water, a
 * slope past its plinth, or the streets and houses that hold it; the rest is free.
 */
export const groundFor = (
  grid: UsableGrid,
  { plinth, sizeX: w, sizeZ: h }: FootprintEnvelope,
  held: Uint8Array,
): { free: number; water: number; slope: number; taken: number } => {
  const level = standing(grid, plinth, w, h);
  const wet = summed(grid, (i) => (grid.water[i] === 0 ? 0 : 1));
  const own = summed(grid, (i) => (grid.water[i] === 0 ? grid.usable[i]! : 1));
  const used = summed(grid, (i) => held[i]!);
  const out = { free: 0, water: 0, slope: 0, taken: 0 };
  for (let i = 0; i < level.length; i += 1) {
    const [minX, minZ] = [grid.minX + (i % grid.sizeX), grid.minZ + Math.floor(i / grid.sizeX)];
    const at = { minX, minZ, maxX: minX + w - 1, maxZ: minZ + h - 1 };
    // Ground of another zone is no place at all.
    if (!inside(grid, at) || own(at) < w * h) continue;
    if (wet(at) > 0) out.water += 1;
    else if (level[i] === 0) out.slope += 1;
    else if (used(at) > 0) out.taken += 1;
    else out.free += 1;
  }
  return out;
};

/** Whether a footprint lies across a bank seen along `dir`: dry in front, water behind. */
const banked = (grid: UsableGrid, at: Bounds2, dir: Cardinal): boolean => {
  const [w, h] = [at.maxX - at.minX + 1, at.maxZ - at.minZ + 1];
  const [span, depth] = dir.dx !== 0 ? [h, w] : [w, h];
  const front = {
    x: dir.dx < 0 ? at.maxX : at.minX,
    z: dir.dz < 0 ? at.maxZ : at.minZ,
  };
  for (let t = 0; t < span; t += 1) {
    let wet = false;
    for (let d = 0; d < depth; d += 1) {
      const x = front.x + dir.dx * d + (dir.dx === 0 ? t : 0);
      const z = front.z + dir.dz * d + (dir.dz === 0 ? t : 0);
      const here = grid.water[gridIndex(grid, x, z)] !== 0;
      if (wet && !here) return false;
      if (d === 0 && here) return false;
      wet = here;
    }
    if (!wet) return false;
  }
  return true;
};

/** The footprint of a house that stands `start` cells off `from` towards `dir`. */
const standingAt = (from: Cell2, dir: Cardinal, start: number, { span, depth }: House): Bounds2 => {
  const lo = -Math.floor((span - 1) / 2);
  const near = { x: from.x + dir.dx * start, z: from.z + dir.dz * start };
  const far = { x: near.x + dir.dx * (depth - 1), z: near.z + dir.dz * (depth - 1) };
  if (dir.dx !== 0) {
    return {
      minX: Math.min(near.x, far.x),
      maxX: Math.max(near.x, far.x),
      minZ: from.z + lo,
      maxZ: from.z + lo + span - 1,
    };
  }
  return {
    minX: from.x + lo,
    maxX: from.x + lo + span - 1,
    minZ: Math.min(near.z, far.z),
    maxZ: Math.max(near.z, far.z),
  };
};

/** Cells from a centerline cell to the first cell of a house beside a straight street. */
const startOf = (street: StreetClass, dir: Cardinal, { yard }: House): number => {
  const { lo, hi } = crossOffsets(street.width);
  const front = Math.max(sideOf(street) + street.setback[0], yard);
  return (dir.dx + dir.dz > 0 ? hi : -lo) + front + 1;
};

/** A straight proposal stays inside the box of its ends. Include every footprint it
 * can test on either side when checking what changed since the last round. */
export const unchangedAlong = (
  grid: UsableGrid,
  houses: readonly House[],
  street: StreetClass,
  before: Uint8Array,
  after: Uint8Array,
) => {
  const changed = summed(grid, (i) => Number(before[i] !== after[i]));
  const reach = Math.max(
    ...houses.map((h) => Math.max(h.span, startOf(street, CARDINALS[0]!, h) + h.depth)),
  );
  return (from: Cell2, to: Cell2) =>
    changed({
      minX: Math.max(grid.minX, Math.min(from.x, to.x) - reach),
      minZ: Math.max(grid.minZ, Math.min(from.z, to.z) - reach),
      maxX: Math.min(grid.minX + grid.sizeX - 1, Math.max(from.x, to.x) + reach),
      maxZ: Math.min(grid.minZ + grid.sizeZ - 1, Math.max(from.z, to.z) + reach),
    }) === 0;
};

const overlaps = (a: Bounds2, b: Bounds2): boolean =>
  a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ;

/** Whether a house may take `at`, facing `dir`: the ground bears it and nothing holds it. */
type Free = (claims: Claims, house: House, at: Bounds2, dir: Cardinal) => boolean;

/** The ground is marked once for each footprint; what is held is summed once for each claims. */
const freeOn = (grid: UsableGrid): Free => {
  const marks = new Map<string, Uint8Array>();
  // A house always presents the same footprint in a given direction. Resolve the shape
  // once, and remember the bank test by corner as well as direction.
  const byHouse = new Map<House, Map<Cardinal, Uint8Array>>();
  const stands = (house: House, at: Bounds2, dir: Cardinal): boolean => {
    if (!inside(grid, at)) return false;
    let faces = byHouse.get(house);
    if (!faces) byHouse.set(house, (faces = new Map()));
    let map = faces.get(dir);
    if (!map) {
      const [w, h] = [at.maxX - at.minX + 1, at.maxZ - at.minZ + 1];
      const key = house.shore ? `${w}x${h}:${dir.dx},${dir.dz}` : `${w}x${h}p${house.plinth}`;
      map = marks.get(key);
      if (!map) {
        map = house.shore
          ? new Uint8Array(grid.water.length).fill(2)
          : standing(grid, house.plinth, w, h);
        marks.set(key, map);
      }
      faces.set(dir, map);
    }
    const i = gridIndex(grid, at.minX, at.minZ);
    if (map[i] === 2) map[i] = Number(banked(grid, at, dir));
    return map[i] === 1;
  };
  const heldIn = new WeakMap<Claims, (b: Bounds2) => number>();
  return (claims, house, at, dir) => {
    if (!stands(house, at, dir)) return false;
    let held = heldIn.get(claims);
    if (!held) heldIn.set(claims, (held = summed(grid, (i) => claims.held[i]!)));
    return held(at) === 0;
  };
};

/** A street's cells in runs of sixteen, each with the box around it. */
const runsIn = (line: readonly Cell2[]) => {
  const runs: Bounds2[] = [];
  for (let i = 0; i < line.length; i += 16) {
    let minX = Infinity,
      maxX = -Infinity,
      minZ = Infinity,
      maxZ = -Infinity;
    const end = Math.min(line.length, i + 16);
    for (let j = i; j < end; j += 1) {
      const { x, z } = line[j]!;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minZ = Math.min(minZ, z);
      maxZ = Math.max(maxZ, z);
    }
    runs.push({ minX, maxX, minZ, maxZ });
  }
  return runs;
};

/** Only index the street if there is a free footprint beside it. */
const turnsBack = (line: readonly Cell2[], street: StreetClass) => {
  const by = Math.floor(street.width / 2) + sideOf(street);
  let runs: Bounds2[] | undefined;
  return ({ minX, maxX, minZ, maxZ }: Bounds2) => {
    const near = { minX: minX - by, maxX: maxX + by, minZ: minZ - by, maxZ: maxZ + by };
    runs ??= runsIn(line);
    for (let i = 0; i < runs.length; i += 1) {
      if (!overlaps(runs[i]!, near)) continue;
      const end = Math.min(line.length, (i + 1) * 16);
      for (let j = i * 16; j < end; j += 1) {
        const { x, z } = line[j]!;
        if (x >= near.minX && x <= near.maxX && z >= near.minZ && z <= near.maxZ) return true;
      }
    }
    return false;
  };
};

const byDemand = (houses: readonly House[], { wanted, missing }: Claims, pathId: string) => {
  const order: number[] = [];
  for (let n = 0; n < houses.length; n += 1) {
    const { front } = houses[n]!;
    if (wanted[n]! < 1 || (front !== undefined && front !== pathId)) continue;
    if (n === missing) order.unshift(n);
    else order.push(n);
  }
  return order;
};

const openAlong = (
  houses: readonly House[],
  free: Free,
  ...[claims, line, street, pathId]: Parameters<Places['open']>
): Opening[] => {
  const wanted = claims.wanted.slice();
  const out: Opening[] = [];
  const order = byDemand(houses, claims, pathId);
  let left = order.reduce((sum, n) => sum + wanted[n]!, 0);
  if (!left) return out;
  const runsInto = turnsBack(line, street);
  const take = (from: Cell2, dir: Cardinal): void => {
    for (const n of order) {
      const house = houses[n]!;
      if (wanted[n]! < 1) continue;
      const at = standingAt(from, dir, startOf(street, dir, house), house);
      if (out.some((o) => overlaps(o.at, at)) || !free(claims, house, at, dir)) continue;
      if (runsInto(at)) continue;
      out.push({ house: n, at: spaced(at, house.gap, dir) });
      wanted[n]! -= 1;
      left -= 1;
      return;
    }
  };
  for (let i = 0; i < line.length && left > 0; i += 1) {
    const cell = line[i]!;
    const [a, b] = line[i + 1] ? [cell, line[i + 1]!] : [line[i - 1] ?? cell, cell];
    // A slanting step is a bend: rows of houses stand beside straight runs.
    if ((a.x === b.x) === (a.z === b.z)) continue;
    const side = a.x === b.x ? 0 : 1;
    take(cell, CARDINALS[side]!);
    take(cell, CARDINALS[side + 2]!);
  }
  return out;
};

const frontsOf = (
  grid: UsableGrid,
  houses: readonly House[],
  free: Free,
  ...[claims, street]: Parameters<Places['fronts']>
): Cell2[] => {
  const found: Cell2[] = [];
  // The ground of the places found, so that no two share any.
  const marked = new Uint8Array(grid.sizeX * grid.sizeZ);
  const shared = ({ minX, maxX, minZ, maxZ }: Bounds2): boolean => {
    for (let z = minZ; z <= maxZ; z += 1) {
      for (let i = gridIndex(grid, minX, z), x = minX; x <= maxX; x += 1, i += 1)
        if (marked[i] === 1) return true;
    }
    return false;
  };
  const place = (house: House, from: Cell2): void => {
    for (const dir of CARDINALS) {
      const at = standingAt(from, dir, startOf(street, dir, house), house);
      if (marked[gridIndex(grid, at.minX, at.minZ)] || !free(claims, house, at, dir) || shared(at))
        continue;
      for (let z = at.minZ; z <= at.maxZ; z += 1)
        marked.fill(1, gridIndex(grid, at.minX, z), gridIndex(grid, at.maxX, z) + 1);
      found.push(from);
      return;
    }
  };
  for (let n = 0; n < houses.length; n += 1) {
    if (claims.wanted[n]! < 1) continue;
    claims.held.forEach((held, i) => {
      const from = { x: grid.minX + (i % grid.sizeX), z: grid.minZ + Math.floor(i / grid.sizeX) };
      if (held === 0) place(houses[n]!, from);
    });
  }
  return found;
};

export const createPlaces = (grid: UsableGrid, houses: readonly House[]): Places => {
  const free = freeOn(grid);
  return {
    houses,
    open: (...asked) => openAlong(houses, free, ...asked),
    fronts: (...asked) => frontsOf(grid, houses, free, ...asked),
  };
};
