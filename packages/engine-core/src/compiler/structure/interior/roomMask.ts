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

const ENCLOSED_ROOM_CACHE = new WeakMap<StructureGrid, Uint8Array>();

const markColumn = (
  mask: Uint8Array,
  grid: StructureGrid,
  room: StructureRoomMeta,
  x: number,
  z: number,
) => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || z < 0 || z >= d) return;
  for (let y = Math.max(0, room.from[1] - 1); y <= Math.min(h - 1, room.to[1] + 1); y++) {
    const role = classifyRoomCell(room, x, y, z);
    mask[(y * d + z) * w + x] |=
      ROOM_NEAR | (role === 'outside' ? 0 : ROOM_INSIDE) | (role === 'interior' ? ROOM_AIR : 0);
  }
};
const markRoomInMask = (mask: Uint8Array, grid: StructureGrid, room: StructureRoomMeta): void => {
  visitFootprintBoxes(room, (from, to) => {
    for (let z = from[2] - 1; z <= to[2] + 1; z++) {
      for (let x = from[0] - 1; x <= to[0] + 1; x++) {
        markColumn(mask, grid, room, x, z);
      }
    }
  });
};

const buildEnclosedMask = (grid: StructureGrid): Uint8Array => {
  const [w, h, d] = grid.size;
  const mask = new Uint8Array(w * h * d);
  for (const r of grid.rooms) if (r.enclosed) markRoomInMask(mask, grid, r);
  return mask;
};

const enclosedMaskFor = (grid: StructureGrid): Uint8Array => {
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
  return enclosedMaskFor(grid)[(y * d + z) * w + x]!;
};

export const isInteriorRoomAirCell = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean => (roomFlagsAt(grid, x, y, z) & ROOM_AIR) !== 0;
