import type {
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
} from '../../compiler/structure/contract';
import { isOctagonOutside, isOctagonPerimeter } from '../../compiler/structure/ops/octagon';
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
): boolean =>
  rooms.some(
    (r) =>
      r.enclosed &&
      r.kind !== 'courtyard' &&
      x >= r.from[0] &&
      x <= r.to[0] &&
      y >= r.from[1] &&
      y <= r.to[1] &&
      z >= r.from[2] &&
      z <= r.to[2] &&
      !(r.shape === 'octagon' && isOctagonOutside(x, z, r.from, r.to)),
  );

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

const checkEnvelopeCol = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  breachSet: ReadonlySet<number>,
  roomName: string,
  x: number,
  y: number,
  z: number,
  ox: number,
  oz: number,
  targets: string[],
): number => {
  if (!isEnvelopeBreachCell(grid, paletteMeta, breachSet, x, y, z, ox, oz)) return 0;
  if (targets.length < 4) targets.push(`${roomName}(${x},${y},${z})`);
  return 1;
};

const OCTAGON_CARDINALS: readonly [number, number][] = [
  [0, -1],
  [0, 1],
  [-1, 0],
  [1, 0],
];

const checkOctagonCell = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  breachSet: ReadonlySet<number>,
  room: StructureRoomMeta,
  x: number,
  y: number,
  z: number,
  targets: string[],
): number => {
  for (const [ox, oz] of OCTAGON_CARDINALS) {
    if (!isOctagonOutside(x + ox, z + oz, room.from, room.to)) continue;
    if (checkEnvelopeCol(grid, paletteMeta, breachSet, room.name, x, y, z, ox, oz, targets) > 0) {
      return 1;
    }
  }
  return 0;
};

const scanOctagonRoomBreaches = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  breachSet: ReadonlySet<number>,
  room: StructureRoomMeta,
  y0: number,
  y1: number,
  targets: string[],
): number => {
  let breaches = 0;
  for (let y = y0; y <= y1; y += 1) {
    for (let z = room.from[2]; z <= room.to[2]; z += 1) {
      for (let x = room.from[0]; x <= room.to[0]; x += 1) {
        if (!isOctagonPerimeter(x, z, room.from, room.to)) continue;
        breaches += checkOctagonCell(grid, paletteMeta, breachSet, room, x, y, z, targets);
      }
    }
  }
  return breaches;
};

const scanRectEdgesY = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  breachSet: ReadonlySet<number>,
  room: StructureRoomMeta,
  y: number,
  targets: string[],
): number => {
  let b = 0;
  for (let x = room.from[0] + 1; x <= room.to[0] - 1; x += 1) {
    b += checkEnvelopeCol(
      grid,
      paletteMeta,
      breachSet,
      room.name,
      x,
      y,
      room.from[2],
      0,
      -1,
      targets,
    );
    b += checkEnvelopeCol(grid, paletteMeta, breachSet, room.name, x, y, room.to[2], 0, 1, targets);
  }
  for (let z = room.from[2] + 1; z <= room.to[2] - 1; z += 1) {
    b += checkEnvelopeCol(
      grid,
      paletteMeta,
      breachSet,
      room.name,
      room.from[0],
      y,
      z,
      -1,
      0,
      targets,
    );
    b += checkEnvelopeCol(grid, paletteMeta, breachSet, room.name, room.to[0], y, z, 1, 0, targets);
  }
  return b;
};

/** Scans perimeter walls of an enclosed room (rectangular or octagonal) for unintended air breaches. */
export const scanRoomEnvelopeBreaches = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  breachSet: ReadonlySet<number>,
  room: StructureRoomMeta,
  targets: string[],
): number => {
  const h = grid.size[1];
  const y0 = Math.max(1, room.from[1] + 1);
  const y1 = Math.min(h - 2, room.to[1] - 1);
  if (room.shape === 'octagon') {
    return scanOctagonRoomBreaches(grid, paletteMeta, breachSet, room, y0, y1, targets);
  }
  let breaches = 0;
  for (let y = y0; y <= y1; y += 1) {
    breaches += scanRectEdgesY(grid, paletteMeta, breachSet, room, y, targets);
  }
  return breaches;
};
