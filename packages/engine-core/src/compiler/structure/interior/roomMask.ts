import { CARDINALS, voxelAt } from '../gridQuery';
import { CUBE_FACE_FRAMES } from '../../../model/scene';
import type { CardinalFacing } from '../../../project/structure/contract';
import { classifyFootprintCell } from '../ops/octagon';
import { visitFootprintBoxes, classifyRoomCell } from '../ops/octagon';
import type { StructureGrid, StructureRoomMeta } from '../contract';

export const ROOM_INSIDE = 1;
export const ROOM_NEAR = 2;
const ROOM_AIR = 4;

// Shell construction checks its own bounds before the final grid exists.
export const containsRoomAir = (
  room: Pick<StructureRoomMeta, 'from' | 'to' | 'shape'>,
  x: number,
  y: number,
  z: number,
): boolean => classifyRoomCell(room, x, y, z) === 'interior';

type FaceRows = Map<CardinalFacing, Map<number, Set<number>>>;
interface RoomMask {
  readonly flags: Uint8Array;
  readonly bases: Map<StructureRoomMeta, FaceRows>;
}
const ENCLOSED_ROOM_CACHE = new WeakMap<StructureGrid, RoomMask>();

// Record occupied neighbors of empty floor cells, including the one-cell halo.
const indexBaseAir = (
  rows: FaceRows,
  grid: StructureGrid,
  room: StructureRoomMeta,
  x: number,
  z: number,
) => {
  const y = room.from[1];
  if (voxelAt(grid, x, y, z) > 0) return;
  for (const dir of CARDINALS) {
    const [dx, , dz] = CUBE_FACE_FRAMES[dir].normal;
    const px = x - dx,
      pz = z - dz;
    if (
      classifyFootprintCell(px, pz, room.from, room.to, room.shape) === 'outside' ||
      voxelAt(grid, px, y, pz) <= 0
    )
      continue;
    const v = dz ? pz : px;
    const face = rows.get(dir)!;
    let offsets = face.get(v);
    if (!offsets) {
      offsets = new Set();
      face.set(v, offsets);
    }
    offsets.add(dz ? px : pz);
  }
};

const markColumn = (
  mask: RoomMask,
  grid: StructureGrid,
  room: StructureRoomMeta,
  x: number,
  z: number,
) => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || z < 0 || z >= d) return;
  for (let y = Math.max(0, room.from[1] - 1); y <= Math.min(h - 1, room.to[1] + 1); y++) {
    const role = classifyRoomCell(room, x, y, z);
    mask.flags[(y * d + z) * w + x] |=
      ROOM_NEAR | (role === 'outside' ? 0 : ROOM_INSIDE) | (role === 'interior' ? ROOM_AIR : 0);
  }
};
const markRoomInMask = (mask: RoomMask, grid: StructureGrid, room: StructureRoomMeta): void => {
  const rows: FaceRows = new Map(CARDINALS.map((dir) => [dir, new Map()]));
  mask.bases.set(room, rows);
  visitFootprintBoxes(room, (from, to) => {
    for (let z = from[2] - 1; z <= to[2] + 1; z++) {
      for (let x = from[0] - 1; x <= to[0] + 1; x++) {
        indexBaseAir(rows, grid, room, x, z);
        markColumn(mask, grid, room, x, z);
      }
    }
  });
};

const buildEnclosedMask = (grid: StructureGrid): RoomMask => {
  const [w, h, d] = grid.size;
  const mask: RoomMask = { flags: new Uint8Array(w * h * d), bases: new Map() };
  for (const r of grid.rooms) if (r.enclosed) markRoomInMask(mask, grid, r);
  return mask;
};

const enclosedMaskFor = (grid: StructureGrid): RoomMask => {
  let mask = ENCLOSED_ROOM_CACHE.get(grid);
  if (!mask) {
    mask = buildEnclosedMask(grid);
    ENCLOSED_ROOM_CACHE.set(grid, mask);
  }
  return mask;
};

export const roomFlagsAt = (grid: StructureGrid, x: number, y: number, z: number): number => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return 0;
  return enclosedMaskFor(grid).flags[(y * d + z) * w + x]!;
};

export const isInteriorRoomAirCell = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean => (roomFlagsAt(grid, x, y, z) & ROOM_AIR) !== 0;

export const exposedBaseRows = (
  grid: StructureGrid,
  room: StructureRoomMeta,
  dir: CardinalFacing,
): ReadonlyMap<number, ReadonlySet<number>> => enclosedMaskFor(grid).bases.get(room)!.get(dir)!;
