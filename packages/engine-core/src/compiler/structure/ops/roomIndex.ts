import { packVoxelKey } from '../tiles/voxelKey';
import { visitRoomInteriorBoxes } from './octagon';
import type { IntVec3 } from '../../../project/structure/contract';
import type { StructureRoomMeta } from '../contract';

interface SpatialBounds {
  readonly from: IntVec3;
  readonly to: IntVec3;
}

export interface RoomIndex {
  readonly isRoomInterior: (x: number, y: number, z: number) => boolean;
  readonly rooms: ReadonlyMap<string, StructureRoomMeta>;
  readonly overlappingRoom: (bounds: SpatialBounds) => StructureRoomMeta | undefined;
  readonly registerRoom: (room: StructureRoomMeta) => void;
  readonly roofBounds: (on: string) => SpatialBounds | undefined;
}

// Shared walls and touching floors occupy disjoint half-open volumes.
// Use bounding rectangles even for octagons, as required by shell validation.
const bucket = (value: number) => Math.floor(value / 4);
function* roomBuckets({ from, to }: SpatialBounds) {
  for (let x = bucket(from[0] + 1); x <= bucket(to[0] - 1); x++) {
    for (let y = bucket(from[1]); y <= bucket(to[1] - 1); y++) {
      for (let z = bucket(from[2] + 1); z <= bucket(to[2] - 1); z++) yield packVoxelKey(x, y, z);
    }
  }
}

const intersects = ({ from, to }: SpatialBounds, prev: SpatialBounds) =>
  from[1] < prev.to[1] &&
  to[1] > prev.from[1] &&
  from[0] + 1 <= prev.to[0] - 1 &&
  to[0] - 1 >= prev.from[0] + 1 &&
  from[2] + 1 <= prev.to[2] - 1 &&
  to[2] - 1 >= prev.from[2] + 1;

interface RoomEntry {
  readonly room: StructureRoomMeta;
  readonly order: number;
}
const findOverlap = (buckets: ReadonlyMap<number, RoomEntry[]>, bounds: SpatialBounds) => {
  let first: RoomEntry | undefined;
  for (const key of roomBuckets(bounds)) {
    const list = buckets.get(key);
    if (!list) continue;
    for (const entry of list) {
      if (first && first.order <= entry.order) break;
      if (intersects(bounds, entry.room)) first = entry;
    }
  }
  return first?.room;
};
const createRoomBuckets = () => {
  const buckets = new Map<number, RoomEntry[]>();
  const add = (room: StructureRoomMeta, order: number) => {
    const entry = { room, order };
    for (const key of roomBuckets(room)) {
      const list = buckets.get(key);
      if (list) list.push(entry);
      else buckets.set(key, [entry]);
    }
  };
  return { add, overlappingRoom: (bounds: SpatialBounds) => findOverlap(buckets, bounds) };
};

export const createRoomIndex = (size: IntVec3): RoomIndex => {
  const spatial = createRoomBuckets();
  const rooms = new Map<string, StructureRoomMeta>();
  const [w, h, d] = size;
  let interiors: Uint8Array | undefined;
  const markInterior = ([x0, y0, z0]: IntVec3, [x1, y1, z1]: IntVec3) => {
    interiors ??= new Uint8Array(w * h * d);
    for (let y = y0; y <= y1; y++) {
      for (let z = z0; z <= z1; z++) {
        const row = (y * d + z) * w;
        interiors.fill(1, row + x0, row + x1 + 1);
      }
    }
  };
  let all: SpatialBounds | undefined;

  const bounds = ({ from, to }: StructureRoomMeta, previous?: SpatialBounds): SpatialBounds => {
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
    overlappingRoom: spatial.overlappingRoom,
    isRoomInterior: (x, y, z) =>
      x >= 0 &&
      x < w &&
      y >= 0 &&
      y < h &&
      z >= 0 &&
      z < d &&
      interiors?.[(y * d + z) * w + x] === 1,
    registerRoom(room) {
      // Room shell validation rejects duplicate names before registration.
      spatial.add(room, rooms.size);
      rooms.set(room.name, room);
      visitRoomInteriorBoxes(room, [0, d - 1], markInterior);
      all = bounds(room, all);
    },
    roofBounds(on) {
      if (on === 'all') return all;
      const room = rooms.get(on);
      return room && bounds(room);
    },
  };
};
