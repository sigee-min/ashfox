/**
 * What is spoken for in a zone before anything small is placed: carriageway, shoulders, walks,
 * houses, the sight line of each door and junction, the hedge line of each lot and what earlier
 * zones hold. Which of the other cells are free depends on what asks.
 */
import type { Bounds2 } from '../frontage';
import type { LotPlan } from './lots';
import type { ZoneGround } from './terrain';
import type { Support, ZonePlan } from './types';

export const RESERVED = {
  street: 1,
  shoulder: 2,
  walk: 4,
  house: 8,
  sight: 16,
  hedge: 32,
  taken: 64,
  earlier: 128,
} as const;
const SIGHT_CELLS = 3;

export interface Reservations {
  readonly ground: ZoneGround;
  readonly mask: Uint8Array;
  /** Level of the ground after the plan, of dry cells. */
  readonly level: Int32Array;
  /** 1 inside a lot. */
  readonly yard: Uint8Array;
  /** -1 outside the zone. */
  index(x: number, z: number): number;
}

/** The boxes that earlier zones hold. */
export const claimedBy = (zones: readonly ZonePlan[]): Bounds2[] =>
  zones.flatMap((zone) => [
    ...zone.ground.map(({ x, z }) => ({ minX: x, minZ: z, maxX: x, maxZ: z })),
    ...zone.structures.map((structure) => structure.lot),
    ...zone.objects.map((object) => object.footprint),
  ]);

export const isWater = (reserved: Reservations, x: number, z: number): boolean => {
  const at = reserved.index(x, z);
  return at >= 0 && reserved.ground.grid.water[at] !== 0;
};

/**
 * The height at which a cell takes a thing of this support, or null. `open` names the claims that
 * the request may share; shore is a dry cell beside water, water is the surface of the water.
 */
export const surfaceAt = (
  reserved: Reservations,
  x: number,
  z: number,
  support: Support,
  open: number,
): number | null => {
  const at = reserved.index(x, z);
  if (at < 0 || reserved.mask[at]! & ~open) return null;
  const { water, usable } = reserved.ground.grid;
  if (support === 'water') return water[at] ? reserved.ground.grid.waterLevelTicks[at]! : null;
  if (water[at] || (support === 'land' && !usable[at])) return null;
  return reserved.level[at]!;
};

/** The side of a footprint that touches water, or null. */
export const waterSide = (reserved: Reservations, box: Bounds2) => {
  const sides = [
    { dx: 0, dz: -1 },
    { dx: 1, dz: 0 },
    { dx: 0, dz: 1 },
    { dx: -1, dz: 0 },
  ] as const;
  return (
    sides.find(({ dx, dz }) => {
      for (let z = box.minZ; z <= box.maxZ; z += 1) {
        for (let x = box.minX; x <= box.maxX; x += 1) {
          if (isWater(reserved, x + dx, z + dz)) return true;
        }
      }
      return false;
    }) ?? null
  );
};

type Claim = (x: number, z: number, flag: number, y?: number) => void;

/** Houses and the hedge line of every lot. */
const claimLots = (lots: LotPlan, claim: Claim, inLot: (x: number, z: number) => void) => {
  for (const { lot, footprint } of lots.structures) {
    for (let z = lot.minZ; z <= lot.maxZ; z += 1) {
      for (let x = lot.minX; x <= lot.maxX; x += 1) {
        const ring = x === lot.minX || x === lot.maxX || z === lot.minZ || z === lot.maxZ;
        const inHouse =
          x >= footprint.minX && x <= footprint.maxX && z >= footprint.minZ && z <= footprint.maxZ;
        claim(x, z, inHouse ? RESERVED.house : ring ? RESERVED.hedge : 0);
        inLot(x, z);
      }
    }
  }
};

/** Carriageway, shoulders, walks and the sight of each junction. */
const claimStreets = (lots: LotPlan, claim: Claim) => {
  for (const cell of lots.frontage.shoulders) claim(cell.x, cell.z, RESERVED.shoulder, cell.y);
  for (const cell of lots.frontage.publicCells) {
    claim(cell.x, cell.z, RESERVED.street, cell.y);
    if (cell.surface !== 'junction' && cell.surface !== 'crossing') continue;
    for (let dz = -1; dz <= 1; dz += 1) {
      for (let dx = -1; dx <= 1; dx += 1) claim(cell.x + dx, cell.z + dz, RESERVED.sight);
    }
  }
  for (const cell of lots.walk) claim(cell.x, cell.z, RESERVED.walk, cell.y);
};

const claimDoorSights = (lots: LotPlan, claim: Claim) => {
  for (const door of lots.structures.flatMap(({ doors }) => doors)) {
    const { dx, dz } = door.outward;
    for (let lane = 0; lane < door.width; lane += 1) {
      for (let step = 1; step <= SIGHT_CELLS; step += 1) {
        const x = door.threshold.x + dx * step - dz * lane;
        const z = door.threshold.z + dz * step + dx * lane;
        claim(x, z, RESERVED.sight);
      }
    }
  }
};

export const reserveZone = (
  ground: ZoneGround,
  lots: LotPlan,
  earlier: readonly ZonePlan[],
): Reservations => {
  const { minX, minZ, sizeX, sizeZ } = ground.grid;
  const mask = new Uint8Array(sizeX * sizeZ);
  const level = Int32Array.from(ground.grid.heightTicks);
  const yard = new Uint8Array(mask.length);
  const index = (x: number, z: number) => {
    const inside = x >= minX && x < minX + sizeX && z >= minZ && z < minZ + sizeZ;
    return inside ? (z - minZ) * sizeX + (x - minX) : -1;
  };
  const claim = (x: number, z: number, flag: number, y?: number) => {
    const at = index(x, z);
    if (at < 0) return;
    mask[at]! |= flag;
    if (y !== undefined) level[at] = y;
  };
  for (const box of claimedBy(earlier)) {
    for (let z = box.minZ; z <= box.maxZ; z += 1) {
      for (let x = box.minX; x <= box.maxX; x += 1) claim(x, z, RESERVED.earlier);
    }
  }
  claimLots(lots, claim, (x, z) => {
    const at = index(x, z);
    if (at >= 0) yard[at] = 1;
  });
  for (const { x, z, y } of lots.contacts) claim(x, z, 0, y);
  claimStreets(lots, claim);
  claimDoorSights(lots, claim);
  return { ground, mask, level, yard, index };
};
