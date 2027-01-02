/**
 * What is spoken for in a zone before anything small is placed: travel way, the bands beside it, walks,
 * houses, the sight line of each door and junction, the hedge line of each lot and what earlier
 * zones hold. Which of the other cells are free depends on what asks.
 */
import { groundPatch } from '../support';
import type { Bounds2 } from '../frontage';
import { contentOf } from './lookup';
import type { LotPlan } from './lots';
import type { Quay } from './quay';
import { cellKey } from './surfaceMix';
import type { ZoneGround } from './terrain';
import type {
  GroundCell,
  GroundKind,
  Headroom,
  PlacedObject,
  RegionalInput,
  Support,
  ZonePlan,
} from './types';

export const RESERVED = {
  street: 1,
  side: 2,
  walk: 4,
  house: 8,
  sight: 16,
  hedge: 32,
  taken: 64,
  earlier: 128,
} as const;
const SIGHT_CELLS = 3;

interface CellClaim {
  readonly mask: number;
  readonly level: number;
  readonly room: number;
}

export interface Reservations {
  readonly ground: ZoneGround;
  readonly mask: Uint8Array;
  /** Level of the ground after the plan, of dry cells. */
  readonly level: Int32Array;
  /** Tick of the lowest thing that hangs over a cell. */
  readonly overhead: Int32Array;
  /** Claims what other zones hold, and what hangs from them. */
  join(zones: readonly ZonePlan[]): void;
  /** Crowns and gaps reach past the zone even though their supports cannot. */
  claimAt(x: number, z: number): CellClaim;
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
export const reservedPatch = (
  reserved: Reservations,
  x: number,
  z: number,
  support: Support,
  open: number,
  clearance = 0,
  draft = 0,
): number | null => {
  const at = reserved.index(x, z);
  if (at < 0 || reserved.mask[at]! & ~open) return null;
  const grid = reserved.ground.grid;
  if (support !== 'water' && (grid.water[at] || (support === 'land' && !grid.usable[at])))
    return null;
  return groundPatch(grid, at, support, reserved.level[at], clearance, draft);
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

/** What hangs beyond the footprint of a thing, noted over the cells it reaches. */
export const hang = (reserved: Reservations, object: PlacedObject): void => {
  const { hanging = [], footprint, origin } = object;
  for (const [x, z, ticks] of hanging) {
    const at = reserved.index(footprint.minX + x, footprint.minZ + z);
    if (at >= 0) reserved.overhead[at] = Math.min(reserved.overhead[at]!, origin.y + ticks);
  }
};

/** The cells round a junction or a crossing. */
const claimJunctionSight = (
  { x, z, surface }: Pick<GroundCell, 'x' | 'z' | 'surface'>,
  claim: Claim,
) => {
  if (surface !== 'junction' && surface !== 'crossing') return;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) claim(x + dx, z + dz, RESERVED.sight);
  }
};

const claimDoorSights = (structures: LotPlan['structures'], claim: Claim) => {
  for (const door of structures.flatMap(({ doors }) => doors)) {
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

/** Travel way, the bands beside it, walks and the sight of each junction. */
const claimStreets = (lots: LotPlan, claim: Claim) => {
  for (const cell of lots.frontage.sides) claim(cell.x, cell.z, RESERVED.side, cell.y);
  for (const cell of lots.frontage.publicCells) {
    claim(cell.x, cell.z, RESERVED.street, cell.y);
    claimJunctionSight(cell, claim);
  }
  for (const cell of lots.frontage.walk) claim(cell.x, cell.z, RESERVED.walk, cell.y);
};

/** How ground an earlier zone laid is claimed again; what is not named is the travel way. */
const CLAIMED_AS: Partial<Record<GroundKind, number>> = {
  walk: RESERVED.walk,
  curb: RESERVED.side,
  shoulder: RESERVED.side,
  sidewalk: RESERVED.side,
  verge: RESERVED.side,
  quay: RESERVED.side,
};

/**
 * What earlier zones hold, by what it is, so that nothing later hangs over their houses, walks
 * and doors or lower than a walker over their streets.
 */
const claimEarlier = (earlier: readonly ZonePlan[], claim: Claim) => {
  const box = ({ minX, minZ, maxX, maxZ }: Bounds2, flag: number) => {
    for (let z = minZ; z <= maxZ; z += 1) {
      for (let x = minX; x <= maxX; x += 1) claim(x, z, RESERVED.earlier | flag);
    }
  };
  for (const zone of earlier) {
    for (const { x, z, y, surface } of zone.ground) {
      claim(x, z, RESERVED.earlier | (CLAIMED_AS[surface] ?? RESERVED.street), y);
      claimJunctionSight({ x, z, surface }, claim);
    }
    claimDoorSights(zone.structures, claim);
    for (const { lot, footprint } of zone.structures) {
      box(lot, 0);
      box(footprint, RESERVED.house);
    }
    for (const { footprint } of zone.objects) box(footprint, RESERVED.taken);
  }
};

/** The `headroom` of each street class over the way, the bands and the quay it laid. */
export const headroomOf = (
  { packs }: RegionalInput,
  paths: RegionalInput['intent']['paths'],
  { frontage }: LotPlan,
  quay: Quay['cells'],
): Headroom[] => {
  const classes = new Map(
    paths.map(({ symbol, street, span }) => {
      return [symbol, 2 * contentOf(packs, street, 'street', span).headroom];
    }),
  );
  const ticks = new Map(frontage.edges.map((e) => [e.pathId, classes.get(e.classPathId)!]));
  for (const { id, pathId } of frontage.squares) ticks.set(id, ticks.get(pathId)!);
  return [
    ...frontage.publicCells.map(({ x, z, routeIds }) => {
      return { x, z, ticks: Math.max(...routeIds.map((route) => ticks.get(route) ?? 0)) };
    }),
    ...frontage.sides.map(({ x, z, routeId }) => ({ x, z, ticks: ticks.get(routeId)! })),
    ...[...quay.values()].map(({ x, z, pathId }) => ({ x, z, ticks: ticks.get(pathId)! })),
  ];
};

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

export const reserveZone = (
  ground: ZoneGround,
  lots: LotPlan,
  earlier: readonly ZonePlan[],
  quay: Quay['cells'],
  headroom: readonly Headroom[],
): Reservations => {
  const { minX, minZ, sizeX, sizeZ } = ground.grid;
  const mask = new Uint8Array(sizeX * sizeZ);
  const level = Int32Array.from(ground.grid.heightTicks);
  const yard = new Uint8Array(mask.length);
  const overhead = new Int32Array(mask.length).fill(0x7fffffff);
  const index = (x: number, z: number) => {
    const inside = x >= minX && x < minX + sizeX && z >= minZ && z < minZ + sizeZ;
    return inside ? (z - minZ) * sizeX + (x - minX) : -1;
  };
  const room = new Uint8Array(mask.length);
  const outside = new Map<string, CellClaim>();
  const empty = { mask: 0, level: 0, room: 0 };
  const claimAt = (x: number, z: number, at = index(x, z)) => {
    return at < 0
      ? (outside.get(cellKey(x, z)) ?? empty)
      : { mask: mask[at]!, level: level[at]!, room: room[at]! };
  };
  const claim = (x: number, z: number, flag: number, y?: number, ticks = 0) => {
    const at = index(x, z);
    const prev = claimAt(x, z, at);
    const next = {
      mask: prev.mask | flag,
      level: y ?? prev.level,
      room: Math.max(prev.room, ticks),
    };
    if (at < 0) outside.set(cellKey(x, z), next);
    else {
      mask[at] = next.mask;
      level[at] = next.level;
      room[at] = next.room;
    }
  };
  claimEarlier(earlier, claim);
  claimLots(lots, claim, (x, z) => {
    const at = index(x, z);
    if (at >= 0) yard[at] = 1;
  });
  for (const { x, z, y } of lots.contacts) claim(x, z, 0, y);
  claimStreets(lots, claim);
  for (const cell of quay.values()) claim(cell.x, cell.z, RESERVED.side, cell.y);
  for (const { x, z, y } of lots.porches) claim(x, z, RESERVED.walk, y);
  claimDoorSights(lots.structures, claim);
  for (const { x, z, ticks } of [headroom, ...earlier.map((zone) => zone.headroom)].flat()) {
    claim(x, z, 0, undefined, ticks);
  }
  const hung = (zones: readonly ZonePlan[]) => {
    for (const object of zones.flatMap((zone) => zone.objects)) hang(reserved, object);
  };
  const join = (zones: readonly ZonePlan[]) => {
    claimEarlier(zones, claim);
    for (const { x, z, ticks } of zones.flatMap((zone) => zone.headroom)) {
      claim(x, z, 0, undefined, ticks);
    }
    hung(zones);
  };
  const reserved: Reservations = { ground, mask, level, overhead, claimAt, yard, index, join };
  hung(earlier);
  return reserved;
};
