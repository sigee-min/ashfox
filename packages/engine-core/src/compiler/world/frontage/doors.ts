/**
 * The walks of one lot, found while the lot is taken: every door walks to the frontage of its own
 * lot, beside the walks of the lots that stand already. No other street cell, no other lot and no
 * footprint is ground for a walk, so a walk cannot end at a nearer street that is not its own.
 * A walk keeps to the ground of its lot: the footprint and its front, one walk width around them.
 */
import { resolveAccessBatch, type AccessRequest, type HeldWalks } from '../access';
import { gridIndex, inGrid } from './grid';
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
  readonly target: PublicCell;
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
  held: HeldWalks;
}
type Walks =
  | {
      readonly ok: true;
      readonly held: HeldWalks;
      readonly doors: readonly Walked[];
      /** Every cell the walks and their stoops cover. */
      readonly cells: readonly Cell2[];
    }
  | { readonly ok: false; readonly block: DoorBlock };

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

const within = (b: Bounds2, x: number, z: number, margin: number): boolean =>
  x >= b.minX - margin && x <= b.maxX + margin && z >= b.minZ - margin && z <= b.maxZ + margin;

/** The footprint and the cells in front of it: the ground a walk of the lot may use. */
const groundOf = (footprint: Bounds2, front: readonly Cell2[]): Bounds2 => ({
  minX: Math.min(footprint.minX, ...front.map((c) => c.x)),
  minZ: Math.min(footprint.minZ, ...front.map((c) => c.z)),
  maxX: Math.max(footprint.maxX, ...front.map((c) => c.x)),
  maxZ: Math.max(footprint.maxZ, ...front.map((c) => c.z)),
});

/**
 * Walks all `doors` of the lot of `owner` to `front`, off its `footprint`. `site.held` is not
 * changed; the result holds what it would become.
 */
export const walkDoors = (
  site: WalkSite,
  owner: string,
  doors: readonly PlacedDoor[],
  front: readonly PublicCell[],
  footprint: Bounds2,
): Walks => {
  const { grid, heights, walkWidth } = site;
  const goals = new Set(front.map((c) => gridIndex(grid, c.x, c.z)));
  const own = groundOf(footprint, front);
  const sample = (x: number, z: number) => {
    if (!inGrid(grid, x, z) || !within(own, x, z, walkWidth)) return null;
    if (within(footprint, x, z, 0)) return null;
    const i = gridIndex(grid, x, z);
    if (!goals.has(i) && site.taken(i)) return null;
    return { groundY: heights[i]!, waterY: grid.water[i] ? grid.waterLevelTicks[i]! : null };
  };
  const { minX, minZ, sizeX, sizeZ } = grid;
  const bounds = { minX, minZ, maxX: minX + sizeX - 1, maxZ: minZ + sizeZ - 1 };
  const batch = resolveAccessBatch(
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
    site.held,
  );
  const found: Walked[] = [];
  const cells: Cell2[] = [];
  for (const door of doors) {
    const result = batch.results.find((r) => r.portId === `${owner}/${door.portId}`)!;
    if (!result.ok) {
      const at = result.blockers[0] ?? result.threshold;
      const { x, z, y } = at;
      const by = 'sourceId' in at ? { sourceId: at.sourceId } : {};
      const block = { portId: door.portId, reason: result.reason, x, z, y, ...by };
      return { ok: false, block };
    }
    const { portId, threshold, outward, width } = door;
    const target = front.find((c) => c.id === result.targetId)!;
    const length = result.cost.distance;
    found.push({ portId, threshold, outward, width, target, length });
    cells.push(...result.walk, ...result.stoop);
  }
  return { ok: true, held: batch.held, doors: found, cells };
};
