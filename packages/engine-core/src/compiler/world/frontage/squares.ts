/**
 * Whether a square may lie at a site: the houses asked to front it have their ground on its
 * sides, and a street of the main path's class reaches it from a square already placed and
 * leaves that ground alone. Site and houses are one candidate.
 */
import { CARDINALS, RANK_ORDER, gridIndex, inGrid, sideOf } from './grid';
import type { Opening, Places } from './places';
import {
  createRouterWorkspace,
  type routeTerrain,
  routeSegment,
  stampPlaza,
  stampStreet,
} from './router';
import type { PlacedPlaza, Site } from './topology';
import type { Bounds2, Cardinal, Cell2, PathInput, StreetClass, UsableGrid } from './types';

interface Zone {
  readonly terrain: ReturnType<typeof routeTerrain>;
  readonly grid: UsableGrid;
  readonly places: Places;
  /** The path whose class joins squares; without one a square needs no way. */
  readonly main: PathInput | undefined;
  readonly paths: readonly PathInput[];
  readonly cutFill: number;
  /** Cells kept between streets that run side by side. */
  readonly spacing: number;
}

/** A house stands on a square as beside the main street, without that street's bands. */
export const squareFace = (street: StreetClass): StreetClass => ({
  ...street,
  width: 1,
  curb: 0,
  shoulder: 0,
  sidewalk: 0,
  verge: 0,
});

export const sidesOf = (b: Bounds2): { readonly dir: Cardinal; readonly line: Cell2[] }[] => {
  const xs = Array.from({ length: b.maxX - b.minX + 1 }, (_, k) => b.minX + k);
  const zs = Array.from({ length: b.maxZ - b.minZ + 1 }, (_, k) => b.minZ + k);
  return CARDINALS.map((dir) => ({
    dir,
    line:
      dir.dx === 0
        ? xs.map((x) => ({ x, z: dir.dz < 0 ? b.minZ : b.maxZ }))
        : zs.map((z) => ({ x: dir.dx < 0 ? b.minX : b.maxX, z })),
  }));
};

const mark = (grid: UsableGrid, cells: Uint8Array, b: Bounds2, margin: number): void => {
  for (let z = b.minZ - margin; z <= b.maxZ + margin; z += 1)
    for (let x = b.minX - margin; x <= b.maxX + margin; x += 1)
      if (inGrid(grid, x, z)) cells[gridIndex(grid, x, z)] = 1;
};

/** The ground of the houses that front squares, with the way from the square to each. */
const reservedGround = (grid: UsableGrid, placed: readonly PlacedPlaza[]): Uint8Array => {
  const cells = new Uint8Array(grid.sizeX * grid.sizeZ);
  for (const pl of placed) for (const { at } of pl.fronted) mark(grid, cells, at, 0);
  return cells;
};

/** The grid streets are routed on: reserved ground and the room for bands beside it taken out. */
export const streetGround = (
  grid: UsableGrid,
  placed: readonly PlacedPlaza[],
  margin: number,
): UsableGrid => {
  const taken = new Uint8Array(grid.sizeX * grid.sizeZ);
  for (const pl of placed) for (const { at } of pl.fronted) mark(grid, taken, at, margin);
  return { ...grid, usable: grid.usable.map((free, i) => (taken[i] ? 0 : free)) };
};

/**
 * Ground on the sides of a square for every house asked to front it, taking the sides in the
 * order given; null when they cannot all stand.
 */
const seat = (
  { grid, places, main }: Zone,
  id: string,
  bounds: Bounds2,
  held: Uint8Array,
  order: readonly number[],
): Opening[] | null => {
  const wanted = places.houses.map((house) => (house.front === id ? house.count : 0));
  const out: Opening[] = [];
  if (!main || wanted.every((count) => count === 0)) return out;
  const sides = sidesOf(bounds);
  let claims = { wanted, held };
  for (const n of order) {
    const { dir, line } = sides[n]!;
    for (;;) {
      const found = places.open(claims, line, squareFace(main.street), id);
      if (found.length === 0) break;
      const left = claims.wanted.slice();
      const taken = claims.held.slice();
      for (const opening of found) {
        left[opening.house]! -= 1;
        // From the square's edge to the far side of the house.
        const at = towards(opening.at, bounds, dir);
        mark(grid, taken, at, 0);
        out.push({ house: opening.house, at });
      }
      claims = { wanted: left, held: taken };
    }
  }
  return claims.wanted.every((count) => count === 0) ? out : null;
};

const towards = (at: Bounds2, square: Bounds2, { dx, dz }: Cardinal): Bounds2 => ({
  minX: dx > 0 ? square.maxX + 1 : at.minX,
  maxX: dx < 0 ? square.minX - 1 : at.maxX,
  minZ: dz > 0 ? square.maxZ + 1 : at.minZ,
  maxZ: dz < 0 ? square.minZ - 1 : at.maxZ,
});

/** The squares a street must join to `id`, with its path; else the nearest, by the main path. */
const joined = (
  { paths, main }: Zone,
  { id, center }: Site & { readonly id: string },
  placed: readonly PlacedPlaza[],
): { readonly to: PlacedPlaza; readonly path: PathInput }[] => {
  const named = paths.flatMap((path) => {
    const other = path.from === id ? path.to : path.to === id ? path.from : undefined;
    const to = placed.find((plaza) => plaza.id === other);
    return to ? [{ to, path }] : [];
  });
  if (named.length > 0 || !main || placed.length === 0) return named;
  const apart = (p: PlacedPlaza) =>
    Math.abs(p.center.x - center.x) + Math.abs(p.center.z - center.z);
  return [{ to: placed.reduce((a, b) => (apart(b) < apart(a) ? b : a)), path: main }];
};

/**
 * Cells of the streets that join `plaza` to its squares, laid one after another, highest rank
 * first; null where one of them has no way.
 */
const waysLength = (
  zone: Zone,
  plaza: PlacedPlaza,
  joins: ReturnType<typeof joined>,
  placed: readonly PlacedPlaza[],
): number | null => {
  const { grid, cutFill, spacing } = zone;
  const margin = Math.max(0, ...joins.map(({ path }) => sideOf(path.street)));
  const bend = Math.max(1, ...joins.map(({ path }) => path.street.bend));
  const all = [...placed, plaza];
  const ws = createRouterWorkspace(
    streetGround(grid, all, margin),
    cutFill,
    spacing,
    bend,
    zone.terrain,
  );
  for (const pl of all) stampPlaza(ws, pl.bounds, pl.y);
  let length = 0;
  for (const { to, path } of joins) {
    const { id, street } = path;
    const ends = { startY: to.y, goalY: plaza.y };
    const r = routeSegment(ws, id, to.center, plaza.center, street, ends);
    if (!r.ok || !stampStreet(ws, r.cells, street.width)) return null;
    length += r.cells.length;
  }
  return length;
};

/**
 * Whether every street that joins `plaza` to the squares placed still runs, leading round its
 * front houses no further than they are large.
 */
const reached = (zone: Zone, plaza: PlacedPlaza, placed: readonly PlacedPlaza[]): boolean => {
  const joins = joined(zone, plaza, placed).sort(
    (a, b) => RANK_ORDER[a.path.rank] - RANK_ORDER[b.path.rank],
  );
  if (joins.length === 0) return true;
  const spare = plaza.fronted.reduce(
    (sum, { at }) => sum + at.maxX - at.minX + at.maxZ - at.minZ + 2,
    0,
  );
  const free = waysLength(zone, { ...plaza, fronted: [] }, joins, placed);
  if (free === null) return false;
  if (!plaza.fronted.length) return true;
  const kept = waysLength(zone, plaza, joins, placed);
  return kept !== null && kept <= free + spare;
};

/** The sides of a square, those turned away from the other squares first. */
const awayFirst = (site: Site, placed: readonly PlacedPlaza[]): number[] => {
  const toward = ({ dx, dz }: Cardinal) =>
    placed.reduce((sum, { center }) => {
      const [x, z] = [center.x - site.center.x, center.z - site.center.z];
      return sum + (dx * x + dz * z) / (Math.hypot(x, z) || 1);
    }, 0);
  return CARDINALS.map((_, n) => n).sort((a, b) => toward(CARDINALS[a]!) - toward(CARDINALS[b]!));
};

/** The first way to seat the front houses that leaves a street its way; null without one. */
export const seatSquare = (
  zone: Zone,
  site: Site & { readonly id: string },
  placed: readonly PlacedPlaza[],
): readonly Opening[] | null => {
  const held = reservedGround(zone.grid, placed);
  for (const pl of [...placed, site]) mark(zone.grid, held, pl.bounds, 0);
  const sides = awayFirst(site, placed);
  const tried = new Set<string>();
  for (let first = 0; first < sides.length; first += 1) {
    const order = [...sides.slice(first), ...sides.slice(0, first)];
    const fronted = seat(zone, site.id, site.bounds, held, order);
    if (!fronted) continue;
    const key = JSON.stringify(fronted);
    if (tried.has(key)) continue;
    tried.add(key);
    const plaza = { ...site, links: [], auto: false, fronted };
    if (reached(zone, plaza, placed)) return fronted;
  }
  return null;
};
