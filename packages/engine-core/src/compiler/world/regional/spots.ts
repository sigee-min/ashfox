/** Whether a prop or actor fits at a place, and putting it there. */
import type { WorldBlockIntent } from '../../../project/world/intent';
import type { WorldActorBehaviour } from '../../../project/world/intent';
import type { CardinalDir } from '../access';
import type { Bounds2 } from '../frontage';
import { turned, type ObjectSize } from './measure';
import { RESERVED, surfaceAt, waterSide, type Reservations } from './reserve';
import type { PlacedObject, Support } from './types';

export interface PopulateItem {
  readonly block: WorldBlockIntent<'populate'>;
  readonly kind: 'prop' | 'actor';
  readonly support: Support;
  readonly size: ObjectSize;
  readonly behaviour?: WorldActorBehaviour;
  /** Set for a design that flies: free height under it. */
  readonly flightTicks?: number;
}

export interface Spot {
  readonly x: number;
  readonly z: number;
  readonly facing: CardinalDir;
}

const NEVER_UNDER_A_CROWN = RESERVED.house | RESERVED.walk | RESERVED.sight | RESERVED.taken;

const boxAt = (size: ObjectSize, x: number, z: number): Bounds2 => ({
  minX: x,
  minZ: z,
  maxX: x + size.sizeX - 1,
  maxZ: z + size.sizeZ - 1,
});

/** The footprint beside a cell, growing away from it, looking back at it. */
export const beside = (item: PopulateItem, x: number, z: number, away: CardinalDir): Spot => {
  const facing = { dx: -away.dx as -1 | 0 | 1, dz: -away.dz as -1 | 0 | 1 };
  const size = turned(item.size, facing);
  return {
    x: x + (away.dx < 0 ? 1 - size.sizeX : away.dx),
    z: z + (away.dz < 0 ? 1 - size.sizeZ : away.dz),
    facing,
  };
};

/**
 * The object at a spot if it may stand there: every cell of its footprint free for its support
 * and on one level, deep enough if it floats, and its crown clear of houses, walks and doors.
 * `open` names the claims that it may share.
 */
export const objectAt = (
  reserved: Reservations,
  item: PopulateItem,
  spot: Spot,
  open: number,
): PlacedObject | null => {
  const size = turned(item.size, spot.facing);
  const { x, z } = spot;
  const y = surfaceAt(reserved, x, z, item.support, open);
  if (y === null) return null;
  const { heightTicks } = reserved.ground.grid;
  for (let dz = -size.crown; dz < size.sizeZ + size.crown; dz += 1) {
    for (let dx = -size.crown; dx < size.sizeX + size.crown; dx += 1) {
      const at = reserved.index(x + dx, z + dz);
      if (size.crown > 0 && at >= 0 && reserved.mask[at]! & NEVER_UNDER_A_CROWN) return null;
      if (dx < 0 || dx >= size.sizeX || dz < 0 || dz >= size.sizeZ) continue;
      if (surfaceAt(reserved, x + dx, z + dz, item.support, open) !== y) return null;
      if (item.support === 'water' && y - heightTicks[at]! < size.draftTicks) return null;
    }
  }
  const footprint = boxAt(size, x, z);
  const side = item.support === 'shore' ? waterSide(reserved, footprint) : spot.facing;
  if (!side) return null;
  return {
    id: `${item.block.symbol}:${x}:${z}`,
    kind: item.kind,
    blockSymbol: item.block.symbol,
    packId: item.block.use.id,
    origin: { x, z, y },
    facing: side,
    footprint,
    heightTicks: size.heightTicks,
    behaviour: item.behaviour,
  };
};

export const take = (reserved: Reservations, object: PlacedObject): PlacedObject => {
  const { minX, minZ, maxX, maxZ } = object.footprint;
  for (let z = minZ; z <= maxZ; z += 1) {
    for (let x = minX; x <= maxX; x += 1) reserved.mask[reserved.index(x, z)]! |= RESERVED.taken;
  }
  return object;
};

/** No other object in the footprint or one cell around it, so that nothing forms a wall. */
export const apart = (reserved: Reservations, { footprint }: PlacedObject): boolean => {
  for (let z = footprint.minZ - 1; z <= footprint.maxZ + 1; z += 1) {
    for (let x = footprint.minX - 1; x <= footprint.maxX + 1; x += 1) {
      const at = reserved.index(x, z);
      if (at >= 0 && reserved.mask[at]! & RESERVED.taken) return false;
    }
  }
  return true;
};
