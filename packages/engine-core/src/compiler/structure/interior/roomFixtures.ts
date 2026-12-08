import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta, StructureStairMeta } from '../contract';
import type { InteriorStairSpan } from './contract';

/** A room with the openings and staircases it owns, each in source order. */
interface RoomFixtures {
  readonly room: StructureRoomMeta;
  readonly openings: readonly StructureOpeningMeta[];
  readonly stairs: readonly InteriorStairSpan[];
}

interface StairEntry {
  readonly span: InteriorStairSpan;
  readonly cells: readonly IntVec3[];
  readonly min: IntVec3;
  readonly max: IntVec3;
}

const toStairEntry = (s: StructureStairMeta): StairEntry => {
  const cells = [...s.stepCells, ...s.entryCells, ...s.exitCells];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const cell of cells) {
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], cell[axis]);
      max[axis] = Math.max(max[axis], cell[axis]);
    }
  }
  return {
    cells,
    min,
    max,
    span: {
      id: s.id,
      style: s.style,
      y_from: s.yFrom,
      y_to: s.yTo,
      facing: s.facing,
      exit_facing: s.exitFacing,
      step_cells: s.stepCells,
      entry_cells: s.entryCells,
      exit_cells: s.exitCells,
      ...(s.railCells && s.railCells.length > 0 ? { rail_cells: s.railCells } : {}),
    },
  };
};

const stairTouchesRoom = ({ cells, min, max }: StairEntry, room: StructureRoomMeta): boolean => {
  const { from, to } = room;
  if (max[0] <= from[0] || min[0] >= to[0] || max[2] <= from[2] || min[2] >= to[2]) return false;
  if (max[1] < from[1] || min[1] > to[1]) return false;
  return cells.some(
    ([x, y, z]) =>
      x > from[0] && x < to[0] && y >= from[1] && y <= to[1] && z > from[2] && z < to[2],
  );
};

/** Groups evaluated openings and staircases by room name in one pass over each list. */
export const indexRoomFixtures = (
  rooms: readonly StructureRoomMeta[],
  openings: readonly StructureOpeningMeta[],
  stairs: readonly StructureStairMeta[],
): ReadonlyMap<string, RoomFixtures> => {
  const openingsByRoom = new Map<string, StructureOpeningMeta[]>();
  for (const opening of openings) {
    const owned = openingsByRoom.get(opening.room);
    if (owned) owned.push(opening);
    else openingsByRoom.set(opening.room, [opening]);
  }
  const entries = stairs.map(toStairEntry);
  return new Map(
    rooms.map((room) => [
      room.name,
      {
        room,
        openings: openingsByRoom.get(room.name) ?? [],
        stairs: entries.filter((e) => stairTouchesRoom(e, room)).map((e) => e.span),
      },
    ]),
  );
};
