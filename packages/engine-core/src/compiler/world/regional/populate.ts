/**
 * Lamps, plants, props and actors of one zone, in what the reservations leave free. Inside a zone
 * the order of free cells comes from the seed, the block and the cell: on land yards first, on
 * water and shore the cells near a lot, street or plaza first. A span is tried at the bank only.
 * An exact `count` is met or the build fails.
 */
import { worldBlockHash } from '../../../math/blockHash';
import { CARDINAL_DIRS, type CardinalDir } from '../access';
import type { PublicCell } from '../frontage';
import { alongRoute, type AlongContext } from './along';
import { bankSpots, hullOf, type Spot } from './berths';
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

/** The spots a block may try, each with its nearness rank and its own number. */
const freeSpots = ({ reserved, seed }: AlongContext, item: PopulateItem, open: number) => {
  const { mask, yard, index } = reserved;
  const { minX, minZ, sizeX, water } = reserved.ground.grid;
  const salt = blockSalt(item.block.symbol, seed);
  const steps = item.support === 'land' ? null : settlementSteps(reserved);
  const free: (Spot & { rank: number; hash: number })[] = [];
  const offer = (x: number, z: number, at: number, facing?: CardinalDir) => {
    const hash = worldBlockHash(x, 0, z, salt);
    const rank = steps ? Math.floor((steps[at] ?? mask.length) / NEAR_STEP) : 1 - yard[at]!;
    free.push({ x, z, facing: facing ?? CARDINAL_DIRS[hash & 3]!, rank, hash });
  };
  if (item.hulls && item.support === 'shore') {
    for (const { x, z, facing } of bankSpots(reserved, item.hulls, item.support)) {
      const { sizeX: width, sizeZ: depth } = hullOf(item.hulls, facing);
      offer(x, z, index(x + (width >> 1), z + (depth >> 1)), facing);
    }
  } else {
    for (let at = 0; at < mask.length; at += 1) {
      if (mask[at]! & ~open || (water[at] !== 0) !== (item.support === 'water')) continue;
      offer(minX + (at % sizeX), minZ + Math.floor(at / sizeX), at);
    }
  }
  return free.sort((a, b) => a.rank - b.rank || a.hash - b.hash || a.x - b.x || a.z - b.z);
};

const inZone = (context: AlongContext, item: PopulateItem): PlacedObject[] => {
  const { reserved } = context;
  // Actors may also stand where people walk.
  const open = item.kind === 'actor' ? RESERVED.street | RESERVED.shoulder | RESERVED.walk : 0;
  const free = freeSpots(context, item, open);
  const area = item.size.sizeX * item.size.sizeZ;
  const wanted = item.block.count ?? Math.floor((item.block.density! * free.length) / area);
  const objects: PlacedObject[] = [];
  for (const spot of free) {
    if (objects.length === wanted) break;
    const object = objectAt(reserved, item, spot, open);
    if (object && apart(reserved, object)) objects.push(take(reserved, object));
  }
  return objects;
};

/** Lamps and whatever else follows a line, then spans, plants, props and last the actors. */
const rank = (item: PopulateItem): number => {
  if (item.block.along !== undefined) return 0;
  if (item.hulls && item.support === 'shore') return 1;
  if (item.kind === 'actor') return 4;
  return item.size.crown > 0 ? 2 : 3;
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
    const { along: target, count, name, span } = item.block;
    const route = context.publicCells.filter((cell) => cell.routeIds.includes(target!));
    const placed =
      target === undefined
        ? { objects: inZone(context, item), skipped: 0 }
        : alongRoute(context, item, route);
    if (count !== undefined && placed.objects.length < count) {
      const message = `Only ${placed.objects.length} of ${count} "${name}" fit.`;
      throw new RegionalFailure({ code: 'world.no-room', message, span });
    }
    objects.push(...placed.objects);
    skippedSpacings += count === undefined ? placed.skipped : 0;
  }
  return { objects, skippedSpacings };
};
