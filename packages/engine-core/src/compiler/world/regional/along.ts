/**
 * Objects along a path or plaza. Along a path the sites follow the one network distance, so the
 * rhythm runs on across tiles; along a plaza they follow its border. A `count` is spread evenly
 * over the line. What floats or spans takes the nearest fitting piece of bank from each site.
 */
import { worldBlockHash } from '../../../math/blockHash';
import { CARDINAL_DIRS } from '../access';
import type { PublicCell } from '../frontage';
import { bankSpots, hullOf, type Spot } from './berths';
import { turned } from './measure';
import { RESERVED, type Reservations } from './reserve';
import { apart, beside, objectAt, take, type PopulateItem } from './spots';
import type { PlacedObject } from './types';

export interface AlongContext {
  readonly seed: number;
  readonly reserved: Reservations;
}

interface Placed {
  readonly objects: PlacedObject[];
  /** Spacing steps with no free cell. */
  readonly skipped: number;
}

const BESIDE_A_PATH = RESERVED.shoulder | RESERVED.hedge;

const byDistance = (a: PublicCell, b: PublicCell) =>
  a.networkDistance - b.networkDistance || a.x - b.x || a.z - b.z;

/** The footprints beside each cell, the sides of a cell in an order of their own. */
const sitesBeside = (
  item: PopulateItem,
  cells: readonly PublicCell[],
  order: (spot: Spot) => number,
): Spot[] =>
  [...cells]
    .sort(byDistance)
    .flatMap((cell) =>
      CARDINAL_DIRS.map((away) => beside(item, cell.x, cell.z, away)).sort(
        (a, b) => order(a) - order(b),
      ),
    );

const alongPath = (
  { seed, reserved }: AlongContext,
  item: PopulateItem,
  route: readonly PublicCell[],
): Placed => {
  const spacing = item.block.spacing!;
  const slack = Math.min(spacing, 4);
  const objects: PlacedObject[] = [];
  const steps = new Map<number, PublicCell[]>();
  for (const cell of route) {
    if (cell.surface === 'plaza' || cell.networkDistance % spacing >= slack) continue;
    const step = Math.floor(cell.networkDistance / spacing);
    const cells = steps.get(step);
    if (cells) cells.push(cell);
    else steps.set(step, [cell]);
  }
  let skipped = 0;
  for (const [step, cells] of [...steps].sort((a, b) => a[0] - b[0])) {
    const near = ({ origin }: PlacedObject) =>
      objects.some((other) => {
        const gap = Math.abs(other.origin.x - origin.x) + Math.abs(other.origin.z - origin.z);
        return gap < Math.ceil(spacing / 2);
      });
    const order = (spot: Spot) => worldBlockHash(spot.x, step, spot.z, seed);
    const sites = sitesBeside(item, cells, order);
    const before = objects.length;
    let covered = false;
    for (const spot of sites) {
      const object = objectAt(reserved, item, spot, BESIDE_A_PATH);
      if (!object) continue;
      if (near(object)) covered = true;
      else objects.push(take(reserved, object));
    }
    if (objects.length === before && !covered) skipped += 1;
  }
  return { objects, skipped };
};

/** The border sites of the box around the plaza cells, one walk round it. */
const ringOf = (item: PopulateItem, cells: readonly PublicCell[]): Spot[] => {
  const xs = cells.map((cell) => cell.x);
  const zs = cells.map((cell) => cell.z);
  const left = Math.min(...xs);
  const right = Math.max(...xs);
  const top = Math.min(...zs);
  const bottom = Math.max(...zs);
  const north = { dx: 0, dz: -1 } as const;
  const east = { dx: 1, dz: 0 } as const;
  const south = { dx: 0, dz: 1 } as const;
  const west = { dx: -1, dz: 0 } as const;
  const ring: Spot[] = [];
  for (let x = left; x <= right; x += 1) ring.push(beside(item, x, top, north));
  for (let z = top; z <= bottom; z += 1) ring.push(beside(item, right, z, east));
  for (let x = right; x >= left; x -= 1) ring.push(beside(item, x, bottom, south));
  for (let z = bottom; z >= top; z -= 1) ring.push(beside(item, left, z, west));
  return ring;
};

const alongPlaza = (
  { reserved }: AlongContext,
  item: PopulateItem,
  cells: readonly PublicCell[],
): Placed => {
  const spacing = item.block.spacing!;
  const objects: PlacedObject[] = [];
  let due = 0;
  let skipped = 0;
  for (const [at, spot] of ringOf(item, cells).entries()) {
    if (at < due) continue;
    const object = objectAt(reserved, item, spot, BESIDE_A_PATH);
    if (object) {
      objects.push(take(reserved, object));
      due = at + spacing;
    } else if (at >= due + spacing - 1) {
      skipped += 1;
      due += spacing;
    }
  }
  return { objects, skipped };
};

type Site = { readonly x: number; readonly z: number };

/** The sites at which an item is due: `count` spread evenly over the line, else one a step. */
const dueSites = (item: PopulateItem, route: readonly PublicCell[], isPlaza: boolean): Site[] => {
  const { count, spacing } = item.block;
  const line: readonly Site[] = isPlaza ? ringOf(item, route) : [...route].sort(byDistance);
  if (count !== undefined)
    return Array.from(
      { length: count },
      (_, i) => line[Math.floor(((i + 0.5) * line.length) / count)]!,
    );
  const step = (site: Site, at: number) =>
    Math.floor((isPlaza ? at : (site as PublicCell).networkDistance) / spacing!);
  return [...new Map(line.map((site, at) => [step(site, at), site])).values()];
};

/** Each due site takes the nearest spot that still takes the item. */
const nearest = (
  reserved: Reservations,
  item: PopulateItem,
  spots: readonly Spot[],
  due: readonly Site[],
): Placed => {
  const objects: PlacedObject[] = [];
  for (const site of due) {
    const off = ({ x, z, facing }: Spot) => {
      const { sizeX, sizeZ } = item.hulls ? hullOf(item.hulls, facing) : turned(item.size, facing);
      const dx = Math.max(x - site.x, 0, site.x - (x + sizeX - 1));
      return dx + Math.max(z - site.z, 0, site.z - (z + sizeZ - 1));
    };
    for (const spot of [...spots].sort((a, b) => off(a) - off(b))) {
      const object = objectAt(reserved, item, spot, BESIDE_A_PATH);
      // Hulls keep water between them; things beside a street may stand close.
      if (!object || (item.hulls && !apart(reserved, object))) continue;
      objects.push(take(reserved, object));
      break;
    }
  }
  return { objects, skipped: due.length - objects.length };
};

export const alongRoute = (
  context: AlongContext,
  item: PopulateItem,
  route: readonly PublicCell[],
): Placed => {
  const { reserved, seed } = context;
  const isPlaza = route.length > 0 && route.every((cell) => cell.surface === 'plaza');
  if (!item.hulls && item.block.count === undefined)
    return (isPlaza ? alongPlaza : alongPath)(context, item, route);
  const order = (spot: Spot) => worldBlockHash(spot.x, 0, spot.z, seed);
  const beside = () => (isPlaza ? ringOf(item, route) : sitesBeside(item, route, order));
  const spots = item.hulls ? bankSpots(reserved, item.hulls, item.support) : beside();
  return nearest(reserved, item, spots, dueSites(item, route, isPlaza));
};
