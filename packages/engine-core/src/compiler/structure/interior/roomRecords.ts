/**
 * Per-room geometry that light, audio and camera read, derived from the finished grid.
 * Boxes are structure-local, in 1/16 block, +Y up and half-open.
 */
import { classifyRoomCell, OPPOSITE, OUTWARD } from '../spatial';
import { roomGrid } from './roomGrid';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import type {
  Box16,
  RoomOpeningRecord,
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
  StructureRoomRecord,
} from '../contract';

const EXTERIOR = 'exterior';
const SIDES = ['north', 'south', 'west', 'east'] as const;

const cells = (from: IntVec3, to: IntVec3): Box16 => [
  from[0] * 16,
  from[1] * 16,
  from[2] * 16,
  (to[0] + 1) * 16,
  (to[1] + 1) * 16,
  (to[2] + 1) * 16,
];

/** Whether two rooms share floor area, walls included. */
const overlaps = (a: StructureRoomMeta, b: StructureRoomMeta, axis: 0 | 1 | 2): boolean =>
  a.from[axis] < b.to[axis] && b.from[axis] < a.to[axis];

const beside = (room: StructureRoomMeta, other: StructureRoomMeta, side: CardinalFacing) => {
  const across = side === 'north' || side === 'south' ? 2 : 0;
  const near = side === 'north' || side === 'west';
  const touches = near
    ? other.to[across] === room.from[across]
    : other.from[across] === room.to[across];
  return touches && overlaps(room, other, 1) && overlaps(room, other, across === 2 ? 0 : 2);
};

const stacked = (lower: StructureRoomMeta, upper: StructureRoomMeta): boolean =>
  upper.from[1] === lower.to[1] && overlaps(lower, upper, 0) && overlaps(lower, upper, 2);

const openingRecord = (
  grid: StructureGrid,
  op: StructureOpeningMeta,
  side: CardinalFacing,
  beyond: string,
): RoomOpeningRecord => {
  const solid = roomGrid(grid).backs;
  const [dx, dz] = OUTWARD[side];
  const blockers: Box16[] = [];
  let clear = 0;
  for (let x = op.from[0]; x <= op.to[0]; x += 1) {
    for (let y = op.from[1]; y <= op.to[1]; y += 1) {
      for (let z = op.from[2]; z <= op.to[2]; z += 1) {
        const blocked = ([-1, 0, 1] as const)
          .map((step): IntVec3 => [x + step * dx, y, z + step * dz])
          .filter((cell) => solid(...cell));
        for (const cell of blocked) blockers.push(cells(cell, cell));
        if (!blocked.length) clear += 256;
      }
    }
  }
  return {
    id: `${side}_${op.kind}_${op.from.join('_')}`,
    kind: op.kind,
    side,
    outward: [dx, 0, dz],
    rect: cells(op.from, op.to),
    clearArea: clear,
    beyond,
    transmits: clear > 0,
    blockers,
  };
};

/** The room on the far side of an opening, read from geometry for doors and glass alike. */
const roomBehind = (op: StructureOpeningMeta, rooms: readonly StructureRoomMeta[]) => {
  const [dx, dz] = OUTWARD[op.wall];
  const x = Math.floor((op.from[0] + op.to[0]) / 2) + dx;
  const z = Math.floor((op.from[2] + op.to[2]) / 2) + dz;
  return rooms.find(
    (room) => room.name !== op.room && classifyRoomCell(room, x, op.from[1], z) !== 'outside',
  );
};

/** Full blocks inside the clear volume, one box per vertical run. */
const occluders = (grid: StructureGrid, room: StructureRoomMeta): readonly Box16[] => {
  const solid = roomGrid(grid).backs;
  const out: Box16[] = [];
  for (let x = room.from[0] + 1; x < room.to[0]; x += 1) {
    for (let z = room.from[2] + 1; z < room.to[2]; z += 1) {
      for (let y = room.from[1] + 1, low = -1; y <= room.to[1]; y += 1) {
        if (y < room.to[1] && solid(x, y, z)) low = low < 0 ? y : low;
        else if (low >= 0) {
          out.push(cells([x, low, z], [x, y - 1, z]));
          low = -1;
        }
      }
    }
  }
  return out;
};

const sixteenths = (at: readonly number[]): IntVec3 =>
  at.map((v) => Math.round(v)) as never as IntVec3;

const interiorsOf = (grid: StructureGrid, room: string) =>
  (grid.interiors ?? []).filter((interior) => interior.input.room_id === room);

const emitters = (grid: StructureGrid, room: string): StructureRoomRecord['emitters'] =>
  interiorsOf(grid, room)
    .flatMap((interior) => interior.playable_meta.hooks)
    .flatMap((hook) =>
      hook.kind === 'toggle_light'
        ? [{ id: hook.light_id, at: sixteenths(hook.position.map((v) => v * 16)) }]
        : [],
    );

const supports = (grid: StructureGrid, room: string): StructureRoomRecord['supports'] =>
  interiorsOf(grid, room)
    .flatMap((interior) => interior.custom_mounts)
    .map(({ id, mount_on, at_16 }) => ({ id, on: mount_on, at: sixteenths(at_16) }));

/** One record for every room of every floor. */
export const roomRecords = (grid: StructureGrid): readonly StructureRoomRecord[] => {
  const idOf = (room: StructureRoomMeta): string => {
    const floor = grid.floors.find((f) => f.y === room.from[1])?.name ?? `y${room.from[1]}`;
    return `${grid.id}/${floor}/${room.name}`;
  };
  return grid.rooms.map((room) => {
    const [f, t] = [room.from, room.to];
    const others = grid.rooms.filter((other) => other !== room);
    const sides: Record<CardinalFacing, readonly [IntVec3, IntVec3]> = {
      north: [
        [f[0], f[1] + 1, f[2]],
        [t[0], t[1] - 1, f[2]],
      ],
      south: [
        [f[0], f[1] + 1, t[2]],
        [t[0], t[1] - 1, t[2]],
      ],
      west: [
        [f[0], f[1] + 1, f[2]],
        [f[0], t[1] - 1, t[2]],
      ],
      east: [
        [t[0], f[1] + 1, f[2]],
        [t[0], t[1] - 1, t[2]],
      ],
    };
    const openings = grid.openings.flatMap((op) => {
      const behind = roomBehind(op, grid.rooms);
      if (op.room === room.name)
        return [openingRecord(grid, op, op.wall, behind ? idOf(behind) : EXTERIOR)];
      if (behind?.name !== room.name) return [];
      const owner = others.find((other) => other.name === op.room)!;
      return [openingRecord(grid, op, OPPOSITE[op.wall], idOf(owner))];
    });
    const walls = SIDES.map((side) => {
      const peer = others.find((other) => beside(room, other, side));
      return { side, box: cells(...sides[side]), neighbor: peer ? idOf(peer) : EXTERIOR };
    });
    const above = others.find((other) => stacked(room, other));
    const adjacent = others.filter(
      (other) =>
        stacked(room, other) ||
        stacked(other, room) ||
        SIDES.some((side) => beside(room, other, side)),
    );
    return {
      id: idOf(room),
      clear: cells([f[0] + 1, f[1] + 1, f[2] + 1], [t[0] - 1, t[1] - 1, t[2] - 1]),
      slab: { box: cells(f, [t[0], f[1], t[2]]), owner: idOf(room) },
      ceiling: { box: cells([f[0], t[1], f[2]], t), owner: idOf(above ?? room) },
      walls,
      openings,
      occluders: occluders(grid, room),
      adjacent: adjacent.map(idOf),
      emitters: emitters(grid, room.name),
      supports: supports(grid, room.name),
    };
  });
};
