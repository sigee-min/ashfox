/**
 * Where a thing on water lies, from its hull. A floating hull keeps its whole envelope on free
 * water of one level with a free cell of water around it, and every cell of its waterline
 * rectangle has its draft. A span, a thing of the shore that reaches under its ground line (a pier), looks out
 * over the water: each lane of it starts at the bank, is dry for at most half and then stays wet.
 */
import { CARDINAL_DIRS, type CardinalDir } from '../access';
import type { Hull } from './measure';
import { isWater, RESERVED, reservedPatch, type Reservations } from './reserve';
import type { Support } from './types';

/** A least corner and the direction an item looks from there. */
export interface Spot {
  readonly x: number;
  readonly z: number;
  readonly facing: CardinalDir;
}

/** What a hull does not come to within a cell of, besides land. */
const NEIGHBOUR = RESERVED.house | RESERVED.taken | RESERVED.earlier;
/** Ticks that the bank under a span may stand over the water. */
const BANK_TICKS = 2;

/** Of the four turns of a hull, the one that looks along `facing`. */
export const hullOf = (hulls: readonly Hull[], facing: CardinalDir): Hull =>
  hulls.find(({ forward }) => forward.dx === facing.dx && forward.dz === facing.dz)!;

const isDry = (reserved: Reservations, x: number, z: number): boolean =>
  reserved.index(x, z) >= 0 && !isWater(reserved, x, z);

/** The water level under a floating hull with its least corner at a cell, or null. */
const afloat = (reserved: Reservations, hull: Hull, x: number, z: number): number | null => {
  const level = reservedPatch(reserved, x, z, 'water', 0);
  if (level === null) return null;
  for (let dz = -1; dz <= hull.sizeZ; dz += 1) {
    for (let dx = -1; dx <= hull.sizeX; dx += 1) {
      const inside = dx >= 0 && dx < hull.sizeX && dz >= 0 && dz < hull.sizeZ;
      const fits = inside
        ? reservedPatch(reserved, x + dx, z + dz, 'water', 0) === level
        : isWater(reserved, x + dx, z + dz) &&
          !(reserved.mask[reserved.index(x + dx, z + dz)]! & NEIGHBOUR);
      if (!fits) return null;
    }
  }
  const { minX, minZ, sizeX, sizeZ, draftTicks } = hull.waterline;
  for (let dz = minZ; dz < minZ + sizeZ; dz += 1) {
    for (let dx = minX; dx < minX + sizeX; dx += 1) {
      if (reservedPatch(reserved, x + dx, z + dz, 'water', 0, 0, draftTicks) === null) return null;
    }
  }
  return level;
};

/**
 * One lane of a span, from its back to its front: the water under it and the height of the bank it
 * starts on, or null where it starts off the bank, is mostly dry or meets land again.
 */
const spanLane = (
  reserved: Reservations,
  { x, z, facing: out }: Spot,
  lane: number,
  length: number,
): { readonly level: number | null; readonly bank: number } | null => {
  const { water } = reserved.ground.grid;
  let level: number | null = null;
  let bank = -Infinity;
  let dry = 0;
  for (let step = 0; step < length; step += 1) {
    const along = out.dx + out.dz > 0 ? step : length - 1 - step;
    const cx = x + (out.dx !== 0 ? along : lane);
    const cz = z + (out.dz !== 0 ? along : lane);
    const at = reserved.index(cx, cz);
    if (at < 0 || reserved.mask[at]) return null;
    const landed = step > 0 || !water[at] || isDry(reserved, cx - out.dx, cz - out.dz);
    if (!landed) return null;
    if (water[at]) {
      const wet = reservedPatch(reserved, cx, cz, 'water', 0);
      if (wet === null || (level !== null && wet !== level)) return null;
      level = wet;
      continue;
    }
    if (dry < step) return null;
    dry += 1;
    const y = reservedPatch(reserved, cx, cz, 'shore', 0);
    if (y === null) return null;
    bank = Math.max(bank, y);
  }
  return dry * 2 > length ? null : { level, bank };
};

/** The water level of a span that looks out from a spot, or null. */
const spanning = (reserved: Reservations, hull: Hull, spot: Spot): number | null => {
  const eastWest = spot.facing.dx !== 0;
  const length = eastWest ? hull.sizeX : hull.sizeZ;
  let level: number | null = null;
  let bank = -Infinity;
  for (let lane = 0; lane < (eastWest ? hull.sizeZ : hull.sizeX); lane += 1) {
    const own = spanLane(reserved, spot, lane, length);
    if (!own || (level !== null && own.level !== null && own.level !== level)) return null;
    level ??= own.level;
    bank = Math.max(bank, own.bank);
  }
  return level !== null && bank <= level + BANK_TICKS ? level : null;
};

/** The water level at which a floating hull or a span lies at a spot, or null. */
export const berthLevel = (
  reserved: Reservations,
  hulls: readonly Hull[],
  support: Support,
  spot: Spot,
): number | null => {
  const hull = hullOf(hulls, spot.facing);
  return support === 'water'
    ? afloat(reserved, hull, spot.x, spot.z)
    : spanning(reserved, hull, spot);
};

/** The spots at one water cell on the bank, with the open water towards `sea`. */
const spotsAt = (
  hulls: readonly Hull[],
  floating: boolean,
  x: number,
  z: number,
  sea: CardinalDir,
): Spot[] =>
  CARDINAL_DIRS.filter(
    (facing) => facing.dx * sea.dx + facing.dz * sea.dz === (floating ? 0 : 1),
  ).flatMap((facing) => {
    const hull = hullOf(hulls, facing);
    return (floating ? [-1] : [0, 1]).map((back) => {
      // Where the least corner lands: from the bank cell out, or centred along the bank.
      const from = (way: number, cell: number, size: number) =>
        way > 0 ? cell - back : way < 0 ? cell + back - size + 1 : cell - (size >> 1);
      return { x: from(sea.dx, x, hull.sizeX), z: from(sea.dz, z, hull.sizeZ), facing };
    });
  });

/**
 * Every way to lie at the bank, in the order of its bank cell: a floating hull alongside, one
 * free cell off; a span straight out, its back on the first water cell or the last dry one.
 */
export const bankSpots = (
  reserved: Reservations,
  hulls: readonly Hull[],
  support: Support,
): Spot[] => {
  const { minX, minZ, sizeX, water } = reserved.ground.grid;
  const spots: Spot[] = [];
  for (let at = 0; at < water.length; at += 1) {
    if (!water[at] || reserved.mask[at]) continue;
    const x = minX + (at % sizeX);
    const z = minZ + Math.floor(at / sizeX);
    for (const sea of CARDINAL_DIRS) {
      if (!isDry(reserved, x - sea.dx, z - sea.dz)) continue;
      spots.push(...spotsAt(hulls, support === 'water', x, z, sea));
    }
  }
  return spots;
};
