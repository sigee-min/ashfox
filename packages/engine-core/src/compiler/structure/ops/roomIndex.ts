import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';

interface RoofBounds {
  readonly from: IntVec3;
  readonly to: IntVec3;
}

export interface RoomIndex {
  readonly rooms: ReadonlyMap<string, StructureRoomMeta>;
  readonly registerRoom: (room: StructureRoomMeta) => void;
  readonly roofBounds: (on: string) => RoofBounds | undefined;
}

export const createRoomIndex = (size: IntVec3): RoomIndex => {
  const rooms = new Map<string, StructureRoomMeta>();
  let all: RoofBounds | undefined;

  const bounds = ({ from, to }: StructureRoomMeta, previous?: RoofBounds): RoofBounds => {
    const top = size[1] - 1;
    if (!previous) return { from: [from[0], to[1], from[2]], to: [to[0], top, to[2]] };
    return {
      from: [
        Math.min(previous.from[0], from[0]),
        Math.max(previous.from[1], to[1]),
        Math.min(previous.from[2], from[2]),
      ],
      to: [Math.max(previous.to[0], to[0]), top, Math.max(previous.to[2], to[2])],
    };
  };

  return {
    rooms,
    registerRoom(room) {
      // Room shell validation rejects duplicate names before registration.
      rooms.set(room.name, room);
      all = bounds(room, all);
    },
    roofBounds(on) {
      if (on === 'all') return all;
      const room = rooms.get(on);
      return room && bounds(room);
    },
  };
};
