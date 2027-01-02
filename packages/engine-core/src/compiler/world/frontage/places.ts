/**
 * Where houses can stand, and which of those still wanted a stretch of street would open. The
 * ground is marked once for each footprint; what streets and counted houses take of it is kept up
 * as the network grows. This ranks stretches only: the lot solver decides what stands.
 */
import {
  CARDINALS,
  boundsInGrid,
  boundsOf,
  cellAt,
  clipped,
  coverAt,
  crossOffsets,
  expandBounds,
  fillBounds,
  gridIndex,
  inBounds,
  inGrid,
  isLandCell,
  overlaps,
  sideOf,
  someInBounds,
} from './grid';
import type {
  Bounds2,
  Cardinal,
  Cell2,
  FootprintEnvelope,
  FrontageInput,
  StreetClass,
  UsableGrid,
} from './types';

/** The footprints of one shape still wanted beside a street, as they stand to it. */
interface House {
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
  /** Requested street length including gaps, before widening for walks. */
  readonly length: number;
  /** Narrowest frontage and depth reserved between parallel streets. */
  readonly front: number;
  readonly clearance: number;
  readonly index: ReadonlyMap<string, number>;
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

export const footprintSize = ({ sizeX, sizeZ, face }: FootprintEnvelope, normal = face) =>
  normal.dz !== 0 ? { span: sizeX, depth: sizeZ } : { span: sizeZ, depth: sizeX };

export const frontageGap = (span: number, cover: number): number =>
  Math.round(span * (1 / cover - 1));

export const createPlaces = (
  { grid, placements = [], zone, walkWidth = 0 }: FrontageInput,
  width: number,
): Places => {
  const cover = coverAt(zone.cover, 0);
  let length = 0;
  let narrowest = Infinity;
  let shallowest = Infinity;
  const shapes = new Map<string, House & { count: number; ids: string[] }>();
  for (const { sourceId, count, front, footprint: fp, support = 'land' } of placements) {
    if (support === 'water') continue;
    const size = footprintSize(fp);
    const yard = fp.doors.length > 0 ? walkWidth : 0;
    // A door elsewhere than the front walks round the house, down one side and behind it.
    const turned = (d: Cardinal) => d.dx !== fp.face.dx || d.dz !== fp.face.dz;
    const round = fp.doors.some((door) => turned(door.outward)) ? walkWidth : 0;
    const [span, depth] = [size.span + round, size.depth + round];
    const gap = frontageGap(size.span, cover);
    const { plinth } = fp;
    const key = `${span} ${depth} ${plinth} ${yard} ${gap} ${support} ${front ?? ''}`;
    length += count * (size.span + gap);
    narrowest = Math.min(narrowest, size.span);
    shallowest = Math.min(shallowest, size.depth + 1);
    const known = shapes.get(key);
    if (known) {
      known.count += count;
      known.ids.push(sourceId);
      continue;
    }
    shapes.set(key, {
      ids: [sourceId],
      span,
      depth,
      plinth,
      yard,
      gap,
      count,
      shore: support === 'shore',
      ...(front ? { front } : {}),
    });
  }
  // The largest find a place first: the small fit where they cannot.
  const index = new Map<string, number>();
  const houses = [...shapes.values()]
    .sort((a, b) => b.span * b.depth - a.span * a.depth)
    .map(({ ids, ...house }, n) => {
      for (const id of ids) index.set(id, n);
      return house;
    });
  // With no house asked, a street is worth the ground as deep as itself that it opens.
  if (!houses.length) {
    const open = { plinth: 0, yard: 0, gap: 0 };
    houses.push({ span: width, depth: width, ...open, count: Infinity, shore: false });
  }
  const free = freeOn(grid);
  const site = stationSites(grid, houses, free);
  return {
    length,
    front: narrowest === Infinity ? width : narrowest,
    clearance: length > 0 ? shallowest : 0,
    index,
    houses,
    open: (...asked) => openAlong(houses, site, ...asked),
    fronts: (...asked) => frontsOf(grid, houses, free, ...asked),
  };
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
const forEachFootprint = (
  grid: UsableGrid,
  plinth: number,
  w: number,
  h: number,
  visit: (i: number, at: Bounds2, level: boolean) => void,
): void => {
  const box = (values: Int32Array) => widest(grid, widest(grid, values, w, 1), h, grid.sizeX);
  const high = box(grid.heightTicks);
  const low = box(grid.heightTicks.map((v) => -v));
  const dry = summed(grid, (i) => Number(isLandCell(grid, i)));
  for (let i = 0; i < high.length; i += 1) {
    const { x: minX, z: minZ } = cellAt(grid, i);
    const at = { minX, minZ, maxX: minX + w - 1, maxZ: minZ + h - 1 };
    const flat = high[i]! + low[i]! <= 2 * plinth;
    if (boundsInGrid(grid, at)) visit(i, at, dry(at) === w * h && flat);
  }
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
  const wet = summed(grid, (i) => (grid.water[i] === 0 ? 0 : 1));
  const own = summed(grid, (i) => (grid.water[i] === 0 ? grid.usable[i]! : 1));
  const used = summed(grid, (i) => held[i]!);
  const out = { free: 0, water: 0, slope: 0, taken: 0 };
  forEachFootprint(grid, plinth, w, h, (_, at, level) => {
    // Ground of another zone is no place at all.
    if (own(at) < w * h) return;
    if (wet(at) > 0) out.water += 1;
    else if (!level) out.slope += 1;
    else if (used(at) > 0) out.taken += 1;
    else out.free += 1;
  });
  return out;
};

export const stepAt = (a: Cell2, d: Cardinal, k: number, t: number): [number, number] => [
  a.x + d.dx * k - d.dz * t,
  a.z + d.dz * k + d.dx * t,
];

/** Each column ends in water after at most one dry run. A proposal needs the whole
 * front dry, a placed lot just one connected stretch covering the door. */
export const acrossBank = (
  grid: UsableGrid,
  at: Bounds2,
  dir: Cardinal,
  { span, depth }: Pick<House, 'span' | 'depth'>,
  loSpan = 0,
  door = { lo: loSpan, hi: loSpan + span - 1 },
): boolean => {
  const firstCorner = {
    x: dir.dx - dir.dz < 0 ? at.maxX : at.minX,
    z: dir.dz + dir.dx < 0 ? at.maxZ : at.minZ,
  };
  const wet = (d: number, t: number) => {
    const [x, z] = stepAt(firstCorner, dir, d, t - loSpan);
    return inGrid(grid, x, z) && grid.water[gridIndex(grid, x, z)] !== 0;
  };
  let blocks = 0;
  let wasDry = false;
  for (let t = loSpan; t < loSpan + span; t += 1) {
    let first = 0;
    while (first < depth && !wet(first, t)) first += 1;
    if (first === depth || (first === 0 && t >= door.lo && t <= door.hi)) return false;
    for (let d = first + 1; d < depth; d += 1) if (!wet(d, t)) return false;
    if (first > 0 && !wasDry) blocks += 1;
    wasDry = first > 0;
  }
  return blocks === 1;
};

/** A street proposal centres on the positive grid axis. A placed lot aligns to its door. */
export const standingAt = (
  from: Cell2,
  dir: Cardinal,
  start: number,
  { span, depth }: Pick<House, 'span' | 'depth'>,
  first = dir.dx - dir.dz > 0 ? crossOffsets(span).lo : -crossOffsets(span).hi,
): Bounds2 => {
  const [x, z] = stepAt(from, dir, start, first);
  const [farX, farZ] = stepAt(from, dir, start + depth - 1, first + span - 1);
  return {
    minX: Math.min(x, farX),
    minZ: Math.min(z, farZ),
    maxX: Math.max(x, farX),
    maxZ: Math.max(z, farZ),
  };
};

/** Cells from a centerline cell to the first cell of a house beside a straight street. */
const startOf = (street: StreetClass, dir: Cardinal, { yard }: House): number => {
  const { lo, hi } = crossOffsets(street.profile.widest);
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
  return (from: Cell2, to: Cell2) => changed(clipped(grid, boundsOf([from, to]), reach)) === 0;
};

/** Whether a house may take `at`, facing `dir`: the ground bears it and nothing holds it. */
type Free = (claims: Claims, house: House, at: Bounds2, dir: Cardinal) => boolean;

/** The ground is marked once for each footprint; what is held is summed once for each claims. */
const freeOn = (grid: UsableGrid): Free => {
  const marks = new Map<string, Uint8Array>();
  // A house always presents the same footprint in a given direction. Resolve the shape
  // once, and remember the bank test by corner as well as direction.
  const byHouse = new Map<House, Map<Cardinal, Uint8Array>>();
  const stands = (house: House, at: Bounds2, dir: Cardinal): boolean => {
    if (!boundsInGrid(grid, at)) return false;
    let faces = byHouse.get(house);
    if (!faces) byHouse.set(house, (faces = new Map()));
    let map = faces.get(dir);
    if (!map) {
      const [w, h] = [at.maxX - at.minX + 1, at.maxZ - at.minZ + 1];
      const key = house.shore ? `${w}x${h}:${dir.dx},${dir.dz}` : `${w}x${h}p${house.plinth}`;
      map = marks.get(key);
      if (!map) {
        const cells = new Uint8Array(grid.water.length);
        if (house.shore) cells.fill(2);
        else
          forEachFootprint(grid, house.plinth, w, h, (i, _, level) => {
            cells[i] = Number(level);
          });
        map = cells;
        marks.set(key, map);
      }
      faces.set(dir, map);
    }
    const i = gridIndex(grid, at.minX, at.minZ);
    if (map[i] === 2) map[i] = Number(acrossBank(grid, at, dir, house));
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

/** A station occurs in many proposed streets. Remember its available sites only
 * for the current street class and claims, before a proposal takes its own lots. */
const stationSites = (grid: UsableGrid, houses: readonly House[], free: Free) => {
  const sites = new Map<number, Bounds2 | null>();
  let previous: Claims | undefined;
  let street: StreetClass | undefined;
  return (claims: Claims, road: StreetClass, n: number, from: Cell2, side: number) => {
    if (previous !== claims || street !== road) {
      sites.clear();
      previous = claims;
      street = road;
    }
    const key = (gridIndex(grid, from.x, from.z) * houses.length + n) * CARDINALS.length + side;
    const known = sites.get(key);
    if (known !== undefined) return known;
    const house = houses[n]!;
    const dir = CARDINALS[side]!;
    const at = standingAt(from, dir, startOf(road, dir, house), house);
    const site = free(claims, house, at, dir) ? at : null;
    sites.set(key, site);
    return site;
  };
};

/** Index a run only when a free footprint reaches it. */
const turnsBack = (line: readonly Cell2[], street: StreetClass) => {
  const by = Math.floor(street.profile.widest / 2) + sideOf(street);
  const runs: { cells: readonly Cell2[]; bounds: Bounds2 }[] = [];
  const size = 16;
  return (at: Bounds2) => {
    const near = expandBounds(at, by);
    for (let i = 0; i * size < line.length; i += 1) {
      if (!runs[i]) {
        const cells = line.slice(i * size, (i + 1) * size);
        runs.push({ cells, bounds: boundsOf(cells) });
      }
      const { bounds, cells } = runs[i]!;
      if (overlaps(bounds, near) && cells.some(({ x, z }) => inBounds(near, x, z))) return true;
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
  site: ReturnType<typeof stationSites>,
  ...[claims, line, street, pathId]: Parameters<Places['open']>
): Opening[] => {
  const wanted = claims.wanted.slice();
  const out: Opening[] = [];
  const order = byDemand(houses, claims, pathId);
  let left = order.reduce((sum, n) => sum + wanted[n]!, 0);
  if (!left) return out;
  const runsInto = turnsBack(line, street);
  const take = (from: Cell2, side: number): void => {
    for (const n of order) {
      const house = houses[n]!;
      if (wanted[n]! < 1) continue;
      const at = site(claims, street, n, from, side);
      if (!at || out.some((o) => overlaps(o.at, at))) continue;
      if (runsInto(at)) continue;
      out.push({ house: n, at: spaced(at, house.gap, CARDINALS[side]!) });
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
    take(cell, side);
    take(cell, side + 2);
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
  const occupied = (i: number) => marked[i] === 1;
  const place = (house: House, from: Cell2): void => {
    for (const dir of CARDINALS) {
      const at = standingAt(from, dir, startOf(street, dir, house), house);
      if (
        marked[gridIndex(grid, at.minX, at.minZ)] ||
        !free(claims, house, at, dir) ||
        someInBounds(grid, at, occupied)
      )
        continue;
      fillBounds(grid, marked, at, 1);
      found.push(from);
      return;
    }
  };
  for (let n = 0; n < houses.length; n += 1) {
    if (claims.wanted[n]! < 1) continue;
    claims.held.forEach((held, i) => {
      if (held === 0) place(houses[n]!, cellAt(grid, i));
    });
  }
  return found;
};
