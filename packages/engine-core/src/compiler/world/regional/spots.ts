/** Whether a prop or actor fits at a place, and putting it there. */
import { binding, freeVoxel, groundLine } from '../support';
import type { WorldBlockIntent } from '../../../project/world/intent';
import { MIN_VANILLA_HEADROOM_BLOCKS } from '../../structure/interior/contract';
import type { WorldActorBehaviour } from '../../../project/world/intent';
import type { CardinalDir } from '../access';
import type { Bounds2 } from '../frontage';
import { berthLevel, hullOf, type Spot } from './berths';
import { contentOf } from './lookup';
import { cellSize, hangingOf, measureObject, turned, type Hull, type ObjectSize } from './measure';
import { hang, RESERVED, reservedPatch, waterSide, type Reservations } from './reserve';
import { RegionalFailure, type RegionalInput, type PlacedObject, type Support } from './types';

export interface PopulateItem {
  readonly block: WorldBlockIntent<'populate'>;
  readonly kind: PlacedObject['kind'];
  readonly support: Support;
  readonly size: ObjectSize;
  readonly behaviour?: WorldActorBehaviour;
  /** Set for a design that flies: free height under it. */
  readonly flightTicks?: number;
  /** Set for a floating thing and a span: its hull in each of the four turns. */
  readonly hulls?: readonly Hull[];
}

/** What of an item says where it may stand; a prop of an edge rule states no more. */
export type Setting = Pick<PopulateItem, 'kind' | 'support' | 'size' | 'behaviour' | 'hulls'> & {
  readonly block: {
    readonly symbol: string;
    readonly use: { readonly id: string };
  };
};

export function objectItem<B extends WorldBlockIntent<'at'> | WorldBlockIntent<'populate'>>(
  input: RegionalInput,
  block: B,
  support: Support,
) {
  const kind = block.use.kind === 'actor' ? 'actor' : block.use.kind === 'block' ? 'block' : 'prop';
  const content =
    kind === 'block'
      ? undefined
      : contentOf(input.packs, block.use, block.use.kind === 'light' ? 'light' : kind, block.span);
  const source = content && input.objectOf(content.object);
  const size = source ? measureObject(source, input.intent.block / 1000) : cellSize(block.use.id);
  if (size.cell && (kind === 'actor' || support === 'water'))
    throw new RegionalFailure({
      code: 'world.invalid-placement',
      message: 'A grid fixture requires a supported prop cell.',
      span: block.span,
    });
  const behaviour = content?.kind === 'actor' ? content.behaviour : undefined;
  return { source, item: { block, kind, support, size, behaviour } as const };
}

/** The height a walker needs, the one the interiors are held to. */
const WALKER_TICKS = 2 * MIN_VANILLA_HEADROOM_BLOCKS;
/** Where walkers go that a crown may reach over, when it is high enough. */
const OPEN_TO_A_CROWN = RESERVED.street | RESERVED.side;
const NEVER_UNDER_A_CROWN = RESERVED.house | RESERVED.walk | RESERVED.sight | RESERVED.taken;

type Sides = Pick<ObjectSize, 'sizeX' | 'sizeZ'>;

const boxAt = (size: Sides, x: number, z: number): Bounds2 => ({
  minX: x,
  minZ: z,
  maxX: x + size.sizeX - 1,
  maxZ: z + size.sizeZ - 1,
});

/** The footprint beside a cell, growing away from it, looking back at it. */
export const beside = (item: Setting, x: number, z: number, away: CardinalDir): Spot => {
  const facing = { dx: -away.dx as -1 | 0 | 1, dz: -away.dz as -1 | 0 | 1 };
  const size = turned(item.size, facing);
  return {
    x: x + (away.dx < 0 ? -size.sizeX : away.dx),
    z: z + (away.dz < 0 ? -size.sizeZ : away.dz),
    facing,
  };
};

/** The record of an item with its footprint from a spot on, at height `y`. */
export const placed = (
  item: Setting,
  spot: Spot,
  y: number,
  size: Sides,
  anchor: PlacedObject['anchor'] = [spot.x + size.sizeX / 2, spot.z + size.sizeZ / 2],
): Omit<PlacedObject, 'binding'> => {
  const { x, z, facing } = spot;
  const hanging = item.hulls
    ? []
    : hangingOf(item.size, facing, size, anchor[0] - x, anchor[1] - z);
  return {
    id: `${item.block.symbol}:${x}:${z}`,
    kind: item.kind,
    blockSymbol: item.block.symbol,
    packId: item.block.use.id,
    origin: { x, z, y },
    anchor,
    cell: item.size.cell,
    facing,
    footprint: boxAt(size, x, z),
    heightTicks: item.size.heightTicks,
    ...(hanging.length > 0 && { hanging }),
    behaviour: item.behaviour,
  };
};

function grounded(
  reserved: Reservations,
  item: Setting,
  spot: Spot,
  y: number,
  size: Sides,
): PlacedObject {
  const object = placed(item, spot, y, size);
  const box = object.footprint,
    grid = reserved.ground.grid;
  const cells = [];
  for (let x = box.minX; x <= box.maxX; x++)
    for (let z = box.minZ; z <= box.maxZ; z++) {
      let u = x,
        v = z,
        i = reserved.index(u, v);
      if (item.support === 'shore' && grid.water[i]) {
        u -= spot.facing.dx;
        v -= spot.facing.dz;
        if (u >= box.minX && u <= box.maxX && v >= box.minZ && v <= box.maxZ) continue;
        i = reserved.index(u, v);
      }
      const level = grid.water[i] ? groundLine(grid, i) : reserved.level[i]!;
      cells.push({ x: u, y: Math.floor((level - 1) / 2), z: v });
    }
  return {
    ...object,
    binding: binding(
      box,
      spot.facing,
      [y, y],
      item.size.heightTicks,
      item.support,
      { x: 0, y: 1, z: 0 },
      cells,
    ),
  };
}

/** Whether a crown with its underside at this tick may hang over a cell: clear, with walker room. */
const roomUnder = (reserved: Reservations, x: number, z: number, underside: number): boolean => {
  const { mask, level, room } = reserved.claimAt(x, z);
  return (
    !(mask & NEVER_UNDER_A_CROWN) &&
    (!(mask & OPEN_TO_A_CROWN) || underside - level >= Math.max(WALKER_TICKS, room))
  );
};

/** The finished grade, if the entire footprint has support and clearance. */
export function standingLevel(
  reserved: Reservations,
  item: Setting,
  { x, z }: Pick<Spot, 'x' | 'z'>,
  open: number,
  size: Sides,
) {
  const needs =
    item.kind === 'actor' ? Math.max(WALKER_TICKS, item.size.heightTicks) : item.size.heightTicks;
  let level: number | null = null;
  for (let dz = 0; dz < size.sizeZ; dz++) {
    for (let dx = 0; dx < size.sizeX; dx++) {
      const y = reservedPatch(reserved, x + dx, z + dz, item.support, open, needs);
      if (y === null || (level !== null && level !== y)) return null;
      if (reserved.overhead[reserved.index(x + dx, z + dz)]! - y < needs) return null;
      level = y;
    }
  }
  return level !== null && item.size.cell && !freeVoxel(level) ? null : level;
}

/**
 * The object at a spot if it may stand there: every cell of its footprint free for its support
 * and on one level with room under what hangs there; every cell it hangs over is clear of houses,
 * walks and doors, and over a street it is as high as the class keeps free. `open` names the claims
 * that it may share. What floats or spans the bank is checked by its hull instead.
 */
export const objectAt = (
  reserved: Reservations,
  item: Setting,
  spot: Spot,
  open: number,
): PlacedObject | null => {
  const { x, z, facing } = spot;
  if (item.hulls) {
    const level = berthLevel(reserved, item.hulls, item.support, spot);
    if (level === null) return null;
    return {
      ...grounded(reserved, item, spot, level, hullOf(item.hulls, facing)),
      waterline: true,
    };
  }
  const size = turned(item.size, facing);
  const y = standingLevel(reserved, item, spot, open, size);
  if (y === null) return null;
  // A thing of the shore is delivered facing the water, whatever way it was tried.
  const side = item.support === 'shore' ? waterSide(reserved, boxAt(size, x, z)) : facing;
  if (!side) return null;
  const object = grounded(reserved, item, { x, z, facing: side }, y, size);
  const room = object.hanging?.every(([dx, dz, ticks]) =>
    roomUnder(reserved, x + dx, z + dz, y + ticks),
  );
  return room === false ? null : object;
};

export const take = (reserved: Reservations, object: PlacedObject): PlacedObject => {
  const { minX, minZ, maxX, maxZ } = object.footprint;
  for (let z = minZ; z <= maxZ; z += 1) {
    for (let x = minX; x <= maxX; x += 1) reserved.mask[reserved.index(x, z)]! |= RESERVED.taken;
  }
  hang(reserved, object);
  return object;
};

/** No other object in the footprint or one cell around it, so that nothing forms a wall. */
export const apart = (reserved: Reservations, { footprint }: PlacedObject): boolean => {
  for (let z = footprint.minZ - 1; z <= footprint.maxZ + 1; z += 1) {
    for (let x = footprint.minX - 1; x <= footprint.maxX + 1; x += 1) {
      if (reserved.claimAt(x, z).mask & RESERVED.taken) return false;
    }
  }
  return true;
};
