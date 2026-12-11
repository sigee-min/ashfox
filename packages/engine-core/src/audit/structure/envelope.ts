import type {
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../compiler/structure/contract';
import { DIRS4 } from '../../compiler/structure/gridQuery';
import {
  classifyFootprintCell,
  classifyRoomCell,
  isEnclosedRoom,
  visitRoomPerimeter,
} from '../../compiler/structure/ops/octagon';
import type { PaletteStateMeta } from './paletteMeta';

const isWallBarrierAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const st = grid.voxels[(y * d + z) * w + x]!;
  return st > 0 && paletteMeta[st]!.isWallBarrier;
};

const isCoveredByOpening = (
  openings: readonly StructureOpeningMeta[],
  x: number,
  y: number,
  z: number,
): boolean =>
  openings.some(
    (op) =>
      x >= op.from[0] &&
      x <= op.to[0] &&
      y >= op.from[1] &&
      y <= op.to[1] &&
      z >= op.from[2] &&
      z <= op.to[2],
  );

const isInsideEnclosedRoom = (
  rooms: readonly StructureRoomMeta[],
  x: number,
  y: number,
  z: number,
): boolean => rooms.some((r) => isEnclosedRoom(r) && classifyRoomCell(r, x, y, z) !== 'outside');

/** Builds a fast index set of intentional weathering wall-breach coordinates. */
export const buildBreachSet = (grid: StructureGrid): ReadonlySet<number> => {
  const [w, , d] = grid.size;
  const out = new Set<number>();
  for (const [x, y, z] of grid.intentionalBreaches ?? []) out.add((y * d + z) * w + x);
  return out;
};

const isEnvelopeBreachCell = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  breachSet: ReadonlySet<number>,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
): boolean => {
  const [w, , d] = grid.size;
  if (breachSet.has((y * d + z) * w + x)) return false;
  if (isWallBarrierAt(grid, paletteMeta, x, y, z)) return false;
  if (isCoveredByOpening(grid.openings, x, y, z)) return false;
  if (isInsideEnclosedRoom(grid.rooms, x + ox, y, z + oz)) return false;
  return !isWallBarrierAt(grid, paletteMeta, x + ox, y, z + oz);
};

const footprintRole = (room: StructureRoomMeta, x: number, z: number) =>
  classifyFootprintCell(x, z, room.from, room.to, room.shape);

const checkWallCell = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  breachSet: ReadonlySet<number>,
  room: StructureRoomMeta,
  x: number,
  y: number,
  z: number,
  targets: string[],
): number => {
  for (const [ox, oz] of DIRS4) {
    if (footprintRole(room, x + ox, z + oz) !== 'outside') continue;
    if (!isEnvelopeBreachCell(grid, paletteMeta, breachSet, x, y, z, ox, oz)) continue;
    if (targets.length < 4) targets.push(`${room.name}(${x},${y},${z})`);
    return 1;
  }
  return 0;
};

const isInteriorFacingWall = (room: StructureRoomMeta, x: number, z: number): boolean =>
  DIRS4.some(([dx, dz]) => footprintRole(room, x + dx, z + dz) === 'interior');

/** Scans the shell perimeter for unintended air breaches. Diagonal-only corners cannot leak. */
export const scanRoomEnvelopeBreaches = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  breachSet: ReadonlySet<number>,
  room: StructureRoomMeta,
  targets: string[],
): number => {
  const y0 = Math.max(1, room.from[1] + 1);
  const y1 = Math.min(grid.size[1] - 2, room.to[1] - 1);
  let breaches = 0;
  visitRoomPerimeter(room, (x, z) => {
    if (!isInteriorFacingWall(room, x, z)) return;
    for (let y = y0; y <= y1; y += 1) {
      breaches += checkWallCell(grid, paletteMeta, breachSet, room, x, y, z, targets);
    }
  });
  return breaches;
};
