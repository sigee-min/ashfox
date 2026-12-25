/**
 * Per-room geometry that light, audio and camera read, derived from the finished grid.
 * Boxes are structure-local, in 1/16 block, +Y up and half-open.
 */
import { compareText } from '@ashfox/internal-contracts';
import { classifyFootprintCell, octagonWallRange, OPPOSITE, OUTWARD } from '../spatial';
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
        ? [
            {
              id: hook.light_id,
              defaultOn: hook.default_on,
              at: sixteenths(hook.position.map((v) => v * 16)),
            },
          ]
        : [],
    );

const supports = (grid: StructureGrid, room: string): StructureRoomRecord['supports'] =>
  interiorsOf(grid, room)
    .flatMap((interior) => interior.custom_mounts)
    .map(({ id, mount_on, at_16 }) => ({ id, on: mount_on, at: sixteenths(at_16) }));

interface Span {
  readonly start: number;
  readonly end: number;
  readonly low: number;
  high: number;
  readonly peer: StructureRoomMeta | null;
}

/** Merge equal runs across consecutive rows. Undefined skips cells outside the footprint. */
const spans = (
  start: number,
  end: number,
  low: number,
  high: number,
  owner: (u: number, v: number) => StructureRoomMeta | null | undefined,
) => {
  const result: Span[] = [];
  let previous = new Map<number, Span>();
  for (let v = low; v <= high; v++) {
    const row = new Map<number, Span>();
    for (let u = start; u <= end;) {
      const first = u;
      const peer = owner(u++, v);
      while (u <= end && owner(u, v) === peer) u++;
      if (peer === undefined) continue;
      let span = previous.get(first);
      if (span && span.end === u - 1 && span.peer === peer) span.high = v;
      else {
        span = { start: first, end: u - 1, low: v, high: v, peer };
        result.push(span);
      }
      row.set(first, span);
    }
    previous = row;
  }
  return result;
};

const inside = (room: StructureRoomMeta, x: number, z: number) =>
  classifyFootprintCell(x, z, room.from, room.to, room.shape) !== 'outside';

/** At a shared edge, the footprint starting there owns the voxel. */
const ownerAt = (peers: readonly StructureRoomMeta[], x: number, z: number, y?: number) => {
  let owner: StructureRoomMeta | null = null;
  for (const peer of peers) {
    if (y !== undefined && (y <= peer.from[1] || y >= peer.to[1])) continue;
    if (!inside(peer, x, z)) continue;
    if (
      !owner ||
      peer.from[0] > owner.from[0] ||
      (peer.from[0] === owner.from[0] && peer.from[2] > owner.from[2])
    )
      owner = peer;
  }
  return owner;
};

const wallSpans = (
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
  side: CardinalFacing,
) => {
  const { from: f, to: t } = room;
  const axis = side === 'north' || side === 'south' ? 0 : 2;
  const fixed = axis === 0 ? 2 : 0;
  const plane = side === 'north' || side === 'west' ? f[fixed] : t[fixed];
  const point = (u: number, y: number): IntVec3 => (axis === 0 ? [u, y, plane] : [plane, y, u]);
  const [first, last] =
    room.shape === 'octagon' ? octagonWallRange(f, t, side) : [f[axis], t[axis]];
  const peers = rooms.filter((other) => beside(room, other, side));
  return spans(first, last, f[1] + 1, t[1] - 1, (u, y) => {
    const [x, , z] = point(u, y);
    return ownerAt(peers, x, z, y);
  }).map(({ start, end, low, high, peer }) => ({
    side,
    peer,
    from: point(start, low),
    to: point(end, high),
  }));
};

const ceilingSpans = (
  grid: StructureGrid,
  room: StructureRoomMeta,
  rooms: readonly StructureRoomMeta[],
  idOf: (r: StructureRoomMeta) => string,
) => {
  const { from: f, to: t } = room;
  const above = rooms.filter((p) => stacked(room, p));
  const { holds } = roomGrid(grid);
  return spans(f[0], t[0], f[2], t[2], (x, z) => {
    if (!inside(room, x, z)) return undefined;
    return holds(x, t[1], z) ? ownerAt(above, x, z) : null;
  }).map(({ start, end, low, high, peer }) => ({
    box: cells([start, t[1], low], [end, t[1], high]),
    owner: idOf(peer ?? room),
  }));
};

const clip = (
  op: StructureOpeningMeta,
  wall: ReturnType<typeof wallSpans>[number],
): StructureOpeningMeta | undefined => {
  const from: IntVec3 = [
    Math.max(op.from[0], wall.from[0]),
    Math.max(op.from[1], wall.from[1]),
    Math.max(op.from[2], wall.from[2]),
  ];
  const to: IntVec3 = [
    Math.min(op.to[0], wall.to[0]),
    Math.min(op.to[1], wall.to[1]),
    Math.min(op.to[2], wall.to[2]),
  ];
  if (from.some((n, i) => n > to[i]!)) return;
  return { ...op, from, to };
};

/** Only headroom carved through a shared slab can connect floors. Merge just the surviving
 * cells, never the bounding box of a flight. The lower room stores the opening once. */
const stairOpenings = (
  grid: StructureGrid,
  room: StructureRoomMeta,
  idOf: (room: StructureRoomMeta) => string,
): RoomOpeningRecord[] => {
  const y = room.to[1];
  const { holds } = roomGrid(grid);
  const cuts = new Set<number>();
  const key = (x: number, z: number) => x + z * grid.size[0];
  for (const stair of grid.stairs ?? []) {
    if (stair.yTo !== y || (stair.inRoom && stair.inRoom !== room.name)) continue;
    for (const [x, , z] of stair.slabCuts) {
      if (inside(room, x, z) && !holds(x, y, z) && !holds(x, y + 1, z)) cuts.add(key(x, z));
    }
  }
  if (!cuts.size) return [];
  const above = grid.rooms.filter((other) => stacked(room, other));
  return spans(room.from[0] + 1, room.to[0] - 1, room.from[2] + 1, room.to[2] - 1, (x, z) =>
    cuts.has(key(x, z)) ? (ownerAt(above, x, z) ?? undefined) : undefined,
  ).map(({ start, end, low, high, peer }) => ({
    id: `up_stair_${start}_${y}_${low}`,
    kind: 'stair',
    side: 'up',
    outward: [0, 1, 0],
    rect: cells([start, y, low], [end, y, high]),
    clearArea: (end - start + 1) * (high - low + 1) * 256,
    beyond: idOf(peer!),
    transmits: true,
    blockers: [],
  }));
};

export const resolveRoomGeometry = (grid: StructureGrid) => {
  const idOf = (room: StructureRoomMeta): string => {
    const floor = grid.floors.find((f) => f.y === room.from[1])?.name ?? `y${room.from[1]}`;
    return `${grid.id}/${floor}/${room.name}`;
  };
  const { rooms } = grid;
  const boundaries = new Map(
    rooms.map((room) => [
      room.name,
      {
        room,
        walls: SIDES.flatMap((side) => wallSpans(room, rooms, side)),
        openings: stairOpenings(grid, room, idOf),
        adjacent: new Set<string>(),
      },
    ]),
  );
  for (const { room, openings, adjacent } of boundaries.values()) {
    for (const { beyond } of openings) {
      adjacent.add(beyond);
      const peer = rooms.find((other) => idOf(other) === beyond)!;
      boundaries.get(peer.name)!.adjacent.add(idOf(room));
    }
  }
  const openings: StructureOpeningMeta[] = [];
  for (const op of grid.openings) {
    const owner = boundaries.get(op.room)!;
    for (const wall of owner.walls) {
      if (wall.side !== op.wall) continue;
      const part = clip(op, wall);
      if (!part) continue;
      const { peer } = wall;
      const record = openingRecord(grid, part, op.wall, peer ? idOf(peer) : EXTERIOR);
      owner.openings.push(record);
      openings.push(
        peer && record.transmits && op.kind !== 'window' && op.kind !== 'bay_window'
          ? { ...part, connectsRooms: [op.room, peer.name] }
          : part,
      );
      if (peer)
        boundaries
          .get(peer.name)!
          .openings.push(openingRecord(grid, part, OPPOSITE[op.wall], idOf(owner.room)));
    }
  }
  const roomRecords = grid.rooms.map((room): StructureRoomRecord => {
    const [f, t] = [room.from, room.to];
    const boundary = boundaries.get(room.name)!;
    const walls = boundary.walls.map(({ side, peer, from, to }) => ({
      side,
      box: cells(from, to),
      neighbor: peer ? idOf(peer) : EXTERIOR,
    }));
    for (const { neighbor } of walls) if (neighbor !== EXTERIOR) boundary.adjacent.add(neighbor);
    return {
      id: idOf(room),
      acousticSpace: room.acousticSpace,
      clear: cells([f[0] + 1, f[1] + 1, f[2] + 1], [t[0] - 1, t[1] - 1, t[2] - 1]),
      slab: { box: cells(f, [t[0], f[1], t[2]]), owner: idOf(room) },
      ceiling: ceilingSpans(grid, room, rooms, idOf),
      walls,
      openings: boundary.openings.sort((a, b) => compareText(a.id, b.id)),
      occluders: occluders(grid, room),
      adjacent: [...boundary.adjacent].sort(),
      emitters: emitters(grid, room.name),
      supports: supports(grid, room.name),
    };
  });
  return { roomRecords, openings };
};
