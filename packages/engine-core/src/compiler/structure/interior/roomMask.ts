import type { StructureGrid, StructureRoomMeta } from '../contract';

export const ROOM_INSIDE = 1;
export const ROOM_NEAR = 2;
const ROOM_AIR = 4;

// Shell construction checks its own bounds before the final grid exists.
export const containsRoomAir = (
  { from, to }: Pick<StructureRoomMeta, 'from' | 'to'>,
  x: number,
  y: number,
  z: number,
): boolean => x > from[0] && x < to[0] && y > from[1] && y < to[1] && z > from[2] && z < to[2];

const ENCLOSED_ROOM_CACHE = new WeakMap<StructureGrid, Uint8Array>();

const flagsWithinHalo = (room: StructureRoomMeta, x: number, y: number, z: number): number => {
  const { from, to } = room;
  if (x < from[0] || x > to[0] || y < from[1] || y > to[1] || z < from[2] || z > to[2])
    return ROOM_NEAR;
  return ROOM_NEAR | ROOM_INSIDE | (containsRoomAir(room, x, y, z) ? ROOM_AIR : 0);
};

const markRoomInMask = (
  mask: Uint8Array,
  [w, h, d]: readonly [number, number, number],
  r: StructureGrid['rooms'][number],
): void => {
  const x0 = Math.max(0, r.from[0] - 1);
  const x1 = Math.min(w - 1, r.to[0] + 1);
  const y0 = Math.max(0, r.from[1] - 1);
  const y1 = Math.min(h - 1, r.to[1] + 1);
  const z0 = Math.max(0, r.from[2] - 1);
  const z1 = Math.min(d - 1, r.to[2] + 1);
  for (let y = y0; y <= y1; y += 1) {
    for (let z = z0; z <= z1; z += 1) {
      const row = (y * d + z) * w;
      for (let x = x0; x <= x1; x += 1) {
        mask[row + x] |= flagsWithinHalo(r, x, y, z);
      }
    }
  }
};

const buildEnclosedMask = (grid: StructureGrid): Uint8Array => {
  const [w, h, d] = grid.size;
  const mask = new Uint8Array(w * h * d);
  for (const r of grid.rooms) if (r.enclosed) markRoomInMask(mask, grid.size, r);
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
