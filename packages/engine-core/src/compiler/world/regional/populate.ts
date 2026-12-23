/**
 * Lamps, plants, props and actors of one zone, in what the reservations leave free. Inside a zone
 * the order of free cells comes from the seed, the block and the cell: on land yards first, on
 * water and shore the cells near a lot, street or plaza first. An exact `count` is met or the
 * build fails.
 */
import { worldBlockHash } from '../../../math/blockHash';
import { CARDINAL_DIRS } from '../access';
import type { PublicCell } from '../frontage';
import { alongPath, alongPlaza, type AlongContext } from './along';
import { RESERVED, type Reservations } from './reserve';
import { apart, objectAt, take, type PopulateItem } from './spots';
import { RegionalFailure, type PlacedObject } from './types';

interface PopulateContext extends AlongContext {
  readonly publicCells: readonly PublicCell[];
}

interface Populated {
  readonly objects: readonly PlacedObject[];
  readonly skippedSpacings: number;
}

/** A number of its own for each block, so that two blocks do not ask for the same cells. */
export const blockSalt = (symbol: string, seed: number): number =>
  [...symbol].reduce((sum, char) => (Math.imul(sum, 31) + char.charCodeAt(0)) | 0, seed);

/** Blocks that count as equally near to the settlement. */
const NEAR_STEP = 8;

/** Cardinal steps from each cell to the nearest lot, street or plaza of the zone. */
const settlementSteps = ({ mask, yard, ground }: Reservations): Int32Array => {
  const { sizeX } = ground.grid;
  const steps = Int32Array.from(mask, (flags, at) =>
    yard[at] || flags & RESERVED.street ? 0 : mask.length,
  );
  // One pass from the first cell and one from the last give the exact Manhattan distance.
  for (const way of [1, -1]) {
    for (let at = way > 0 ? 0 : steps.length - 1; at >= 0 && at < steps.length; at += way) {
      const column = at % sizeX;
      const beside = column === (way > 0 ? 0 : sizeX - 1) ? undefined : steps[at - way];
      const before = steps[at - way * sizeX];
      steps[at] = Math.min(steps[at]!, (beside ?? mask.length) + 1, (before ?? mask.length) + 1);
    }
  }
  return steps;
};

const inZone = ({ reserved, seed }: AlongContext, item: PopulateItem): PlacedObject[] => {
  const { mask, yard } = reserved;
  const { minX, minZ, sizeX } = reserved.ground.grid;
  // Actors may also stand where people walk.
  const open = item.kind === 'actor' ? RESERVED.street | RESERVED.shoulder | RESERVED.walk : 0;
  const salt = blockSalt(item.block.symbol, seed);
  const steps = item.support === 'land' ? null : settlementSteps(reserved);
  const free: { x: number; z: number; rank: number; hash: number }[] = [];
  for (let at = 0; at < mask.length; at += 1) {
    if (mask[at]! & ~open) continue;
    const x = minX + (at % sizeX);
    const z = minZ + Math.floor(at / sizeX);
    const water = reserved.ground.grid.water[at] !== 0;
    if (water !== (item.support === 'water')) continue;
    const near = steps ? Math.floor(steps[at]! / NEAR_STEP) : 1 - yard[at]!;
    free.push({ x, z, rank: near, hash: worldBlockHash(x, 0, z, salt) });
  }
  free.sort((a, b) => a.rank - b.rank || a.hash - b.hash || a.x - b.x || a.z - b.z);
  const area = item.size.sizeX * item.size.sizeZ;
  const wanted = item.block.count ?? Math.floor((item.block.density! * free.length) / area);
  const objects: PlacedObject[] = [];
  for (const { x, z, hash } of free) {
    if (objects.length === wanted) break;
    const spot = { x, z, facing: CARDINAL_DIRS[hash & 3]! };
    const object = objectAt(reserved, item, spot, open);
    if (object && apart(reserved, object)) objects.push(take(reserved, object));
  }
  if (item.block.count !== undefined && objects.length < wanted) {
    const message = `Only ${objects.length} of ${wanted} "${item.block.name}" fit into the zone.`;
    throw new RegionalFailure({ code: 'world.no-room', message, span: item.block.span });
  }
  return objects;
};

/** Lamps and whatever else follows a line, then plants, props and last the actors. */
const rank = (item: PopulateItem): number => {
  if (item.block.along !== undefined) return 0;
  if (item.kind === 'actor') return 3;
  return item.size.crown > 0 ? 1 : 2;
};

export const populateZone = (
  context: PopulateContext,
  items: readonly PopulateItem[],
): Populated => {
  const objects: PlacedObject[] = [];
  let skippedSpacings = 0;
  const ordered = [...items].sort(
    (a, b) => rank(a) - rank(b) || (a.block.symbol < b.block.symbol ? -1 : 1),
  );
  for (const item of ordered) {
    const target = item.block.along;
    if (target === undefined) {
      objects.push(...inZone(context, item));
      continue;
    }
    const route = context.publicCells.filter((cell) => cell.routeIds.includes(target));
    const isPlaza = route.length > 0 && route.every((cell) => cell.surface === 'plaza');
    const placed = (isPlaza ? alongPlaza : alongPath)(context, item, route);
    objects.push(...placed.objects);
    skippedSpacings += placed.skipped;
  }
  return { objects, skippedSpacings };
};
