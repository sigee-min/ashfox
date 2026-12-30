import { readCell } from '../bricks';
/**
 * The one voxel grid of the rooms. Every interior cut (alcove recess, doorway, sunken floor,
 * open ceiling) lands here before any finish is meshed, and finishes read only what is left.
 */
import { OPPOSITE, OUTWARD, voxelAt } from '../spatial';
import { alcoveCarveCells, resolveAlcoveGeometry, type AlcoveCarveSpec } from './volume';
import { AIR_STATE } from '../../../project/structure/block';
import type { IntVec3 } from '../../../project/structure/contract';
import type {
  InteriorRoomInput,
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../contract';
import { putVoxel, type EvalState } from '../ops/evalState';
import { defaultBlock, describeBlockState } from '../tiles';

export interface RoomGrid {
  /** A full opaque block that a wall finish can stand against. */
  readonly backs: (x: number, y: number, z: number) => boolean;
  /** Any block that a floor or ceiling finish can rest on. */
  readonly holds: (x: number, y: number, z: number) => boolean;
}

/** Reads the finished grid: doors, windows, stair voids and flues are whatever it holds. */
export const roomGrid = (
  state: Parameters<typeof voxelAt>[0] & Pick<StructureGrid, 'states'>,
): RoomGrid => ({
  backs: (x, y, z) => {
    const value = voxelAt(state, x, y, z);
    if (value <= 0) return false;
    const block = state.states[value]!;
    return block.descriptor.shape === 'full' && describeBlockState(block).solidOpaque;
  },
  holds: (x, y, z) => voxelAt(state, x, y, z) > 0,
});

const canCarveAlcoveCell = (
  state: EvalState,
  carve: AlcoveCarveSpec,
  openings: readonly StructureOpeningMeta[],
): boolean => {
  if (carve.depth_16 <= 0) return false;
  const [w, h, d] = state.size;
  const [x, y, z] = carve.pos;
  if (x < 0 || y <= 0 || z < 0 || x >= w || y >= h - 1 || z >= d) return false;
  if (
    openings.some(
      (op) =>
        op.side === carve.wall &&
        x >= op.from[0] &&
        x <= op.to[0] &&
        z >= op.from[2] &&
        z <= op.to[2],
    )
  )
    return false;
  const cur = voxelAt(state, x, y, z);
  if (cur <= 0) return false;
  const curShape = describeBlockState(state.states[cur]!).shape;
  if (curShape === 'door' || curShape === 'pane') return false;
  const [ix, iz] = OUTWARD[OPPOSITE[carve.wall]];
  if (!roomGrid(state).backs(x - ix, y, z - iz)) return false;
  return voxelAt(state, x + ix, y, z + iz) <= 0;
};

/** Which alcoves of a room have a wall thick enough to be carved. */
export const resolveAlcoveThickWalls = (
  state: EvalState,
  room: InteriorRoomInput,
  openings: readonly StructureOpeningMeta[],
): ReadonlyMap<string, boolean> => {
  const out = new Map<string, boolean>();
  for (const vol of room.volumes) {
    if (vol.kind !== 'alcove') continue;
    const geometry = resolveAlcoveGeometry(room, vol);
    out.set(
      vol.id,
      Boolean(
        geometry &&
        geometry.depth > 0 &&
        [...alcoveCarveCells(geometry)].every((carve) =>
          canCarveAlcoveCell(state, carve, openings),
        ),
      ),
    );
  }
  return out;
};

interface RoomCuts {
  readonly ownerPath: string;
  readonly room: StructureRoomMeta;
  readonly input: InteriorRoomInput;
  readonly openings: readonly StructureOpeningMeta[];
  readonly volumes: {
    readonly alcove_carve_specs: readonly AlcoveCarveSpec[];
    readonly doorway_clearances: readonly IntVec3[];
    readonly sunken_cells: readonly IntVec3[];
  };
}

/** A ceiling cell with open space up to the roof above it. */
interface Loft {
  readonly x: number;
  readonly z: number;
  readonly roof: number;
}

/** The ceiling cells under a roof, or none when another room or the sky is above the room. */
const lofts = (
  state: EvalState,
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
): readonly Loft[] => {
  const y = room.to[1];
  const others = rooms.filter((r) => r !== room && y >= r.from[1] && y <= r.to[1]);
  const shared = (x: number, z: number): boolean =>
    others.some((r) => x >= r.from[0] && x <= r.to[0] && z >= r.from[2] && z <= r.to[2]);
  const out: Loft[] = [];
  for (let z = room.from[2] + 1; z <= room.to[2] - 1; z += 1) {
    for (let x = room.from[0] + 1; x <= room.to[0] - 1; x += 1) {
      let roof = y + 1;
      while (roof < state.size[1] && voxelAt(state, x, roof, z) <= 0) roof += 1;
      if (shared(x, z) || roof >= state.size[1]) return [];
      if (roof > y + 1) out.push({ x, z, roof });
    }
  }
  return out;
};

const hangsBelow = (state: EvalState, x: number, y: number, z: number): boolean => {
  const value = voxelAt(state, x, y - 1, z);
  if (value <= 0) return false;
  const block = state.states[value]!;
  return Boolean(
    block.properties?.hanging === 'true' ||
    describeBlockState(block).shape === 'post' ||
    block.descriptor.hanging,
  );
};

/** Removes the slab under a roof so an open ceiling shows its framing. */
const openCeiling = (
  state: EvalState,
  { ownerPath, room, input }: RoomCuts,
  rooms: readonly StructureRoomMeta[],
  removed: Map<number, number>,
): void => {
  if (!input.profiles.ceiling?.open && !input.volumes.some((v) => v.kind === 'open_truss')) return;
  const y = room.to[1];
  const [w, , d] = state.size;
  for (const { x, z, roof } of lofts(state, room, rooms)) {
    const value = voxelAt(state, x, y, z);
    if (value <= 0) continue;
    if (!hangsBelow(state, x, y, z)) {
      const index = (y * d + z) * w + x;
      if (!readCell(state.protectedAir, index) && !(state.customTags.get(index) ?? null))
        removed.set(index, value);
      putVoxel(state, ownerPath, [x, y, z], AIR_STATE, null, true);
      continue;
    }
    const suspension = defaultBlock(state.catalog.blocks, 'suspension');
    for (let cy = y; cy < roof; cy += 1)
      putVoxel(state, ownerPath, [x, cy, z], suspension, null, true);
  }
};

/** Applies every cut of one room and returns the ceiling blocks it took out. */
export const cutRoomGrid = (
  state: EvalState,
  cuts: RoomCuts,
  rooms: readonly StructureRoomMeta[],
): ReadonlyMap<number, number> => {
  const { ownerPath, input, openings, volumes } = cuts;
  for (const c of volumes.alcove_carve_specs) {
    if (canCarveAlcoveCell(state, c, openings))
      putVoxel(state, ownerPath, c.pos, AIR_STATE, null, true);
  }
  for (const p of volumes.doorway_clearances) {
    putVoxel(state, ownerPath, p, AIR_STATE, null, true);
    putVoxel(state, ownerPath, [p[0], p[1] + 1, p[2]], AIR_STATE, null, true);
  }
  const style = state.catalog.style(input.style_dna.arch);
  const sunkenSlab = {
    ...defaultBlock(state.catalog.blocks, (style.block_palette ?? style.architecture) + '_slab'),
    properties: { type: 'bottom' },
  };
  const [w, h, d] = state.size;
  for (const [x, y, z] of volumes.sunken_cells) {
    if (x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d) {
      putVoxel(state, ownerPath, [x, y, z], sunkenSlab, null, true);
    }
  }
  const removed = new Map<number, number>();
  openCeiling(state, cuts, rooms, removed);
  return removed;
};
