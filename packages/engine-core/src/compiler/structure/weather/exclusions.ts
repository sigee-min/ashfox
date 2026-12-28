import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from '../contract';
import {
  classifyFootprintCell,
  visitFootprintBoxes,
  visitRoomCorners,
  visitRoomInteriorBoxes,
} from '../spatial';

// --- Bounded weathering exclusions ---

export interface WeatheringExclusions {
  readonly isRoomInterior: (x: number, y: number, z: number) => boolean;
  readonly blocksBreach: (x: number, y: number, z: number) => boolean;
  readonly blocksVinesOrRubble: (x: number, y: number, z: number) => boolean;
}

const ROOM_INTERIOR = 1;
const BREACH_PROTECTION = 2;
const PADDED_OPENING = 4;

const addBreachProtection = (
  add: (from: IntVec3, to: IntVec3) => void,
  { from, to, shape }: StructureRoomMeta,
  h: number,
): void => {
  const room = { from, to, shape };
  visitFootprintBoxes(room, ([x, y, z], [ex, ey, ez]) => {
    add([x, 0, z], [ex, y, ez]);
    add([x, ey, z], [ex, h - 1, ez]);
  });
  visitRoomCorners(room, (x, z) => {
    for (let dx = -1; dx <= 1; dx++)
      for (let dz = -1; dz <= 1; dz++) {
        if (shape !== 'octagon' && dx !== 0 && dz !== 0) continue;
        if (classifyFootprintCell(x + dx, z + dz, from, to, shape) === 'perimeter')
          add([x + dx, from[1] + 1, z + dz], [x + dx, to[1] - 1, z + dz]);
      }
  });
};

export const buildWeatheringExclusions = (
  size: IntVec3,
  rooms: ReadonlyMap<string, StructureRoomMeta>,
  openings: readonly StructureOpeningMeta[] | undefined,
): WeatheringExclusions => {
  const [w, h, d] = size;
  if (rooms.size === 0 && !openings?.length) {
    const empty = () => false;
    return { isRoomInterior: empty, blocksBreach: empty, blocksVinesOrRubble: empty };
  }
  const boxes: { from: IntVec3; to: IntVec3; bit: number }[] = [];
  const mark = (bit: number) => (from: IntVec3, to: IntVec3) => {
    boxes.push({ from, to, bit });
  };
  if (rooms.size > 0) {
    for (const room of rooms.values()) visitRoomInteriorBoxes(room, [-1, d], mark(ROOM_INTERIOR));
    for (const room of rooms.values()) addBreachProtection(mark(BREACH_PROTECTION), room, h);
  }
  if (openings?.length) {
    for (const { from, to } of openings)
      mark(PADDED_OPENING)(
        [from[0] - 1, from[1] - 1, from[2] - 1],
        [to[0] + 1, to[1] + 1, to[2] + 1],
      );
  }
  const has = (x: number, y: number, z: number, flag: number) =>
    x >= -1 &&
    x <= w &&
    y >= 0 &&
    y < h &&
    z >= -1 &&
    z <= d &&
    boxes.some(
      ({ from, to, bit }) =>
        (bit & flag) !== 0 &&
        x >= from[0] &&
        x <= to[0] &&
        y >= from[1] &&
        y <= to[1] &&
        z >= from[2] &&
        z <= to[2],
    );
  return {
    isRoomInterior: (x, y, z) => has(x, y, z, ROOM_INTERIOR),
    blocksBreach: (x, y, z) => has(x, y, z, BREACH_PROTECTION | PADDED_OPENING),
    blocksVinesOrRubble: (x, y, z) => has(x, y, z, ROOM_INTERIOR | PADDED_OPENING),
  };
};
