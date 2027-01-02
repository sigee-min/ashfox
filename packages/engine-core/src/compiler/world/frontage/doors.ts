import { groundLine } from '../support';
/**
 * The walks of one lot, found while the lot is taken: every door walks to the frontage of its own
 * lot, beside the walks of the lots that stand already. No other street cell, no other lot and no
 * footprint is ground for a walk, so a walk cannot end at a nearer street that is not its own.
 * A walk keeps to the ground of its lot: the footprint and its front, one walk width around them.
 */
import {
  resolveAccessBatch,
  walkKey,
  type AccessRequest,
  type AccessTerrain,
  type ReservationEntry,
} from '../access';
import { groundBlock } from '../access/obstacles';
import { boundsOf, expandBounds, gridIndex, inBounds, inGrid } from './grid';
import type {
  Bounds2,
  Cardinal,
  Cell2,
  DoorBlock,
  PublicCell,
  UsableGrid,
  WalkCell,
} from './types';

/** A door of a placed footprint. */
export interface PlacedDoor {
  readonly portId: string;
  readonly threshold: WalkCell;
  readonly outward: Cardinal;
  readonly width: number;
  readonly headroomTicks: number;
  readonly swings: boolean;
}
/** A door with the public cell its walk arrives on. */
export interface Walked {
  readonly portId: string;
  readonly threshold: WalkCell;
  readonly outward: Cardinal;
  readonly width: number;
  readonly targetId: string;
  readonly length: number;
}
/** What the walks of a zone are found on. */
export interface WalkSite {
  readonly grid: UsableGrid;
  readonly seed: number;
  readonly walkWidth: number;
  readonly maxCutFill: number;
  /** The ground, with streets and bands at their height. */
  readonly heights: Int32Array;
  /** Whether the cell is taken by a lot or a footprint, or is a street or square. */
  readonly taken: (i: number) => boolean;
  readonly held: Map<number, ReservationEntry>;
  /** The walks found so far on this ground, in every round the streets grew by. */
  readonly known: WalkMemo;
}
/** What the walks of a lot came to, by all that they were found from. */
export type WalkMemo = Map<string, Known>;
type Known =
  | {
      readonly ok: true;
      /** The reservations these walks add or widen. */
      readonly added: readonly (readonly [number, ReservationEntry])[];
      readonly doors: readonly Walked[];
      readonly cells: readonly Cell2[];
    }
  | { readonly ok: false; readonly block: DoorBlock };
type Walks = Extract<Known, { ok: true }> | { readonly ok: false; readonly block?: DoorBlock };

const CANONICAL_OWNER = '\0';
const CANONICAL_PREFIX = `${CANONICAL_OWNER}/`;

const remapPortId = (portId: string, owner: string): string =>
  portId.startsWith(CANONICAL_PREFIX)
    ? `${owner}/${portId.slice(CANONICAL_PREFIX.length)}`
    : portId;

const remapEntry = (entry: ReservationEntry, owner: string): ReservationEntry => {
  const portIds: string[] = [];
  for (const id of entry.portIds) {
    const mapped = remapPortId(id, owner);
    if (!portIds.includes(mapped)) portIds.push(mapped);
  }
  return { ...entry, portIds };
};

const withOwner = (known: Known, owner: string): Known => {
  if (!known.ok) {
    const { sourceId } = known.block;
    if (!sourceId?.startsWith(CANONICAL_PREFIX)) return known;
    return { ok: false, block: { ...known.block, sourceId: remapPortId(sourceId, owner) } };
  }
  return {
    ...known,
    added: known.added.map(([at, entry]) => [at, remapEntry(entry, owner)] as const),
  };
};

const requestOf = (owner: string, door: PlacedDoor): AccessRequest => ({
  placement: { origin: { x: 0, y: 0, z: 0 }, rotation: 0 },
  port: {
    portId: `${owner}/${door.portId}`,
    sourceId: owner,
    localThreshold: door.threshold,
    localOutward: door.outward,
    width: door.width,
    headroomTicks: door.headroomTicks,
    swingDepth: door.swings ? 1 : 0,
    stoopDepth: 1,
  },
});

/** All a lot's walks can see: its doors and front, and the ground and walks round them. */
const seenBy = (
  site: WalkSite,
  asked: readonly unknown[],
  { minX, minZ, maxX, maxZ }: Bounds2,
  sample: AccessTerrain['sample'],
) => {
  const seen = [...asked];
  const nearby = new Map<number, ReservationEntry>();
  for (let z = minZ; z <= maxZ; z += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const ground = sample(x, z);
      seen.push(ground ? `${ground.groundY}/${ground.waterY}` : 0);
      const at = walkKey(x, z);
      const held = site.held.get(at);
      if (held) {
        seen.push(held);
        nearby.set(at, held);
      }
    }
  }
  return { key: JSON.stringify(seen), nearby };
};
const findWalks = (
  site: WalkSite,
  owner: string,
  doors: readonly PlacedDoor[],
  front: readonly PublicCell[],
  sample: AccessTerrain['sample'],
  own: Bounds2,
  nearby: WalkSite['held'],
): Known => {
  const { grid, walkWidth } = site;
  const { minX, minZ, sizeX, sizeZ } = grid;
  const bounds = { minX, minZ, maxX: minX + sizeX - 1, maxZ: minZ + sizeZ - 1 };
  const { results, held } = resolveAccessBatch(
    { bounds, sample },
    front.map((c) => ({ targetId: c.id, x: c.x, z: c.z, y: c.y })),
    [],
    doors.map((door) => requestOf(owner, door)),
    {
      seed: site.seed,
      walkWidth,
      maxSupportTicks: site.maxCutFill,
      // No cell of the lot's ground lies further from a door than the ground is long.
      maxSearchRadius: own.maxX - own.minX + own.maxZ - own.minZ + 2 * walkWidth,
    },
    // No walk can reserve a cell outside the sampled neighbourhood. Shape the
    // complete union once after placement, not on every trial of every house.
    nearby,
  );
  const byPort = new Map<string, (typeof results)[number]>();
  for (const result of results) {
    if (!byPort.has(result.portId)) byPort.set(result.portId, result);
  }
  const found: Walked[] = [];
  const cells: Cell2[] = [];
  for (const door of doors) {
    const result = byPort.get(`${owner}/${door.portId}`)!;
    if (!result.ok) {
      const at = result.blockers[0] ?? result.threshold;
      const { x, z, y } = at;
      const by = 'sourceId' in at ? { sourceId: at.sourceId } : {};
      const block = { portId: door.portId, reason: result.reason, x, z, y, ...by };
      return { ok: false, block };
    }
    const { portId, threshold, outward, width } = door;
    const length = result.cost.distance;
    found.push({ portId, threshold, outward, width, targetId: result.targetId, length });
    cells.push(...result.walk, ...result.stoop);
  }
  const added: [number, ReservationEntry][] = [];
  for (const [at, entry] of held) {
    if (site.held.get(at) !== entry) added.push([at, entry]);
  }
  return { ok: true, added, doors: found, cells };
};

/**
 * Walks all `doors` of the lot of `owner` to `front`, off its `footprint`. `site.held` is not
 * changed; the caller applies the reservations only when it accepts the lot.
 */
export const walkDoors = (
  site: WalkSite,
  owner: string,
  doors: readonly PlacedDoor[],
  front: readonly PublicCell[],
  footprint: Bounds2,
  needBlock: boolean,
): Walks => {
  const { grid, heights, walkWidth, maxCutFill } = site;
  const goals = new Set(front.map((c) => gridIndex(grid, c.x, c.z)));
  const own = boundsOf(front, 0, footprint);
  const sample = (x: number, z: number) => {
    if (!inGrid(grid, x, z) || !inBounds(own, x, z, walkWidth)) return null;
    if (inBounds(footprint, x, z)) return null;
    const i = gridIndex(grid, x, z);
    if (!goals.has(i) && site.taken(i)) return null;
    return { groundY: heights[i]!, waterY: grid.water[i] ? groundLine(grid, i) : null };
  };
  // Every door needs its first stoop cell. Once the first diagnostic for this shape
  // is known, an impossible stoop rules the lot out without routing the other doors.
  if (!needBlock) {
    for (const { threshold: t, outward } of doors) {
      const cell = sample(t.x + outward.dx, t.z + outward.dz);
      if (!cell || groundBlock(cell, t.y, false, maxCutFill)) return { ok: false };
    }
  }
  const around = expandBounds(own, walkWidth);
  // Distance to the civic root, neighbouring route names and the requesting lot
  // owner can change without changing a walk. Only the ordered targets, local
  // ground and nearby reservations enter the solver.
  const targets = front.map(({ id, x, z, y }) => [id, x, z, y]);
  const { key, nearby } = seenBy(site, [maxCutFill, doors, targets, footprint], around, sample);
  let known = site.known.get(key);
  if (!known) {
    known = findWalks(site, CANONICAL_OWNER, doors, front, sample, own, nearby);
    site.known.set(key, known);
  }
  return withOwner(known, owner);
};
