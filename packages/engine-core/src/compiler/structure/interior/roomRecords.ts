/**
 * Per-room geometry that light, audio and camera read, derived from the finished grid.
 * Boxes are structure-local, in 1/16 block, +Y up and half-open.
 */
import { compareText } from '@ashfox/internal-contracts';
import {
  classifyFootprintCell,
  northForwardInstanceYaw,
  octagonWallRange,
  OPPOSITE,
  OUTWARD,
  voxelAt,
} from '../spatial';
import { CUBE_FACE_DIRECTIONS } from '../../../model/scene';
import { measureModelParts, partBounds } from '../../../model/collider';
import type { CompiledModel } from '../../../model/compiled';
import { canonicalRotatePoint } from '../../../model/transform';
import { compiledModelToProjectDocument } from '../../../project/create';
import { createFaceOpacityCheck } from '../../../textures/faceOpacity';
import { resolveRoomGlazing } from './glazing';
import type { StructureCatalog } from '../tiles';
import { cacheBlockState } from '../mesh/atlasTiles';
import { DOOR_LEAF_CENTER, shapeBoxSpecs } from '../mesh/subvoxel';
import { roomGrid } from './roomGrid';
import type { CardinalFacing, IntVec3 } from '../../../project/structure/contract';
import type {
  Box16,
  RoomOpeningRecord,
  StructureGrid,
  StructureOpeningMeta,
  StructureRoomMeta,
  StructureRoomRecord,
  StructureStairMeta,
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
  const leafIds = new Set<string>();
  let clear = 0;
  const revealSplit = op.kind === 'door' && beyond === EXTERIOR ? DOOR_LEAF_CENTER / 16 : 0.5;
  for (let x = op.from[0]; x <= op.to[0]; x += 1) {
    for (let y = op.from[1]; y <= op.to[1]; y += 1) {
      for (let z = op.from[2]; z <= op.to[2]; z += 1) {
        if (op.kind === 'door') {
          leafIds.add(grid.leafCells![(y * grid.size[2] + z) * grid.size[0] + x]!);
        }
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
    ...(leafIds.size ? { leafIds: [...leafIds] } : {}),
    side,
    outward: [dx, 0, dz],
    rect: cells(op.from, op.to),
    clearArea: clear,
    revealSplit,
    beyond,
    transmits: clear > 0,
    blockers,
  };
};

// Round inward after removing floating-point error from cardinal rotations.
const lower16 = (v: number) => Math.ceil(v * 16 - 1e-9);
const upper16 = (v: number) => Math.floor(v * 16 + 1e-9);

// A rotated hull's enclosing box would fill air next to its exposed faces.
const modelBoxes = (model: CompiledModel, yaw: number) => {
  const opaque = createFaceOpacityCheck(compiledModelToProjectDocument(model));
  const boxes: Box16[] = [];
  for (const { node, vertices } of measureModelParts(model.scene)) {
    if (node.kind !== 'cube' || !CUBE_FACE_DIRECTIONS.every((d) => opaque(node.faces[d]))) continue;
    const points = vertices.map((v) => canonicalRotatePoint(v, [0, yaw, 0]));
    const { min, max } = partBounds(points);
    if (points.some((p) => p.some((v, i) => v > min[i]! + 1e-9 && v < max[i]! - 1e-9))) continue;
    const [x, y, z] = [lower16(min[0]), lower16(min[1]), lower16(min[2])];
    const [u, v, w] = [upper16(max[0]), upper16(max[1]), upper16(max[2])];
    if (x < u && y < v && z < w) boxes.push([x + 8, y, z + 8, u + 8, v, w + 8]);
  }
  return boxes;
};

const customBoxes = (grid: StructureGrid, models: Readonly<Record<string, CompiledModel>>) => {
  const cache = new Map<string, Box16[]>();
  const [width, , depth] = grid.size;
  return (x: number, y: number, z: number) => {
    const alias = (grid.customTags.get((y * depth + z) * width + x) ?? null);
    if (!alias) return;
    const yaw = northForwardInstanceYaw(grid.states[voxelAt(grid, x, y, z)]!.facing ?? 'north');
    const key = alias + '/' + yaw;
    let boxes = cache.get(key);
    if (!boxes) {
      boxes = modelBoxes(models[alias]!, yaw);
      cache.set(key, boxes);
    }
    if (boxes.length === 1 && boxes[0]!.every((n, i) => n === (i < 3 ? 0 : 16))) return;
    return boxes;
  };
};

/** Full blocks form vertical runs. Partial solids interrupt the run. */
const occluders = (
  grid: StructureGrid,
  room: StructureRoomMeta,
  custom: ReturnType<typeof customBoxes>,
): readonly Box16[] => {
  const solid = roomGrid(grid).backs;
  const out: Box16[] = [];
  for (let x = room.from[0] + 1; x < room.to[0]; x += 1) {
    for (let z = room.from[2] + 1; z < room.to[2]; z += 1) {
      for (let y = room.from[1] + 1, low = Infinity; y <= room.to[1]; y += 1) {
        const full = y < room.to[1] && solid(x, y, z);
        const parts = full ? custom(x, y, z) : undefined;
        if (full && !parts) low = Math.min(low, y);
        else if (low < y) {
          out.push(cells([x, low, z], [x, y - 1, z]));
          low = Infinity;
        }
        parts?.forEach(([a, b, c, d, e, f]) =>
          out.push([16 * x + a, 16 * y + b, 16 * z + c, 16 * x + d, 16 * y + e, 16 * z + f]),
        );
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

// Split only the unoccupied remainder of the slab cell. The solved mesh recipe
// supplies every cut plane, including the two boxes of an inner corner.
const subtract = (space: Box16, solid: Box16): Box16[] => {
  if ([0, 1, 2].some((i) => space[i]! >= solid[i + 3]! || solid[i]! >= space[i + 3]!))
    return [space];
  const rest: Box16[] = [];
  const middle: [...Box16] = [...space];
  for (const i of [1, 0, 2]) {
    for (const side of [i, i + 3]) {
      if (side === i ? middle[side]! >= solid[side]! : middle[side]! <= solid[side]!) continue;
      const piece: [...Box16] = [...middle];
      piece[side === i ? i + 3 : i] = middle[side] = solid[side]!;
      rest.push(piece);
    }
  }
  return rest;
};

const treadBoxes = (grid: StructureGrid, cell: IntVec3): Box16[] => {
  const state = grid.states[voxelAt(grid, ...cell)];
  if (!state || (state.descriptor.shape !== 'stair' && state.descriptor.shape !== 'slab'))
    return [];
  const { parsed, facing } = cacheBlockState(state);
  const [x, y, z] = cells(cell, cell);
  return shapeBoxSpecs(state.descriptor, parsed, facing).map(({ from, to }) => [
    x + from[0],
    y + from[1],
    z + from[2],
    x + to[0],
    y + to[1],
    z + to[2],
  ]);
};

/** A turning flight has one aperture per pair of rooms. Cells outside the actual cut
 * remain opaque even within its rectangle. */
const stairOpening = (
  id: string,
  beyond: string,
  { cut, treads, recesses }: Flight,
): RoomOpeningRecord => {
  const y = cut[0]![1];
  const x = cut.map((p) => p[0]);
  const z = cut.map((p) => p[2]);
  const from: IntVec3 = [Math.min(...x), y, Math.min(...z)];
  const to: IntVec3 = [Math.max(...x), y, Math.max(...z)];
  const open = new Set(cut.map((cell) => cell.join()));
  const blockers: Box16[] = [];
  for (let u = from[0]; u <= to[0]; u++) {
    for (let v = from[2]; v <= to[2]; v++) {
      const cell: IntVec3 = [u, y, v];
      if (!open.has(cell.join())) blockers.push(cells(cell, cell));
    }
  }
  return {
    id,
    kind: 'stair',
    treads,
    recesses,
    side: 'up',
    outward: [0, 1, 0],
    rect: cells(from, to),
    clearArea: open.size * 256,
    revealSplit: 0.5,
    beyond,
    transmits: true,
    blockers,
  };
};

interface Flight {
  cut: IntVec3[];
  treads: Box16[];
  recesses: Box16[];
}

const fillFlight = (
  grid: StructureGrid,
  room: StructureRoomMeta,
  above: readonly StructureRoomMeta[],
  stair: StructureStairMeta,
  flights: Map<StructureRoomMeta, Flight>,
  occupied: Set<string>,
) => {
  const first = flights.values().next().value;
  if (!first) return;
  for (const cell of [...stair.stepCells, ...stair.stringers]) {
    const [x, y, z] = cell;
    if (occupied.has(cell.join()) || !inside(room, x, z) || y <= room.from[1]) continue;
    const solids = treadBoxes(grid, cell);
    if (!solids.length) continue;
    occupied.add(cell.join());
    const peer = ownerAt(above, x, z);
    const flight = peer && flights.get(peer);
    if (y < stair.yTo) (flight || first).treads.push(...solids);
    else if (flight) {
      flight.treads.push(...solids);
      if (!roomGrid(grid).holds(x, y + 1, z))
        flight.recesses.push(
          ...solids.reduce<Box16[]>(
            (free, box) => free.flatMap((b) => subtract(b, box)),
            [cells(cell, cell)],
          ),
        );
    }
  }
};

const stairOpenings = (
  grid: StructureGrid,
  room: StructureRoomMeta,
  link: (peer: StructureRoomMeta) => string,
): RoomOpeningRecord[] => {
  const { holds } = roomGrid(grid);
  const above = grid.rooms.filter((other) => stacked(room, other));
  const used = new Set<string>();
  const occupied = new Set<string>();
  const result: RoomOpeningRecord[] = [];
  for (const stair of grid.stairs ?? []) {
    if (stair.yTo !== room.to[1] || (stair.inRoom && stair.inRoom !== room.name)) continue;
    const flights = new Map<StructureRoomMeta, Flight>();
    for (const cell of stair.slabCuts) {
      const [x, y, z] = cell;
      if (used.has(cell.join()) || !inside(room, x, z) || holds(x, y, z) || holds(x, y + 1, z))
        continue;
      const peer = ownerAt(above, x, z);
      if (!peer) continue;
      used.add(cell.join());
      const flight = flights.get(peer) ?? { cut: [], treads: [], recesses: [] };
      flight.cut.push(cell);
      flights.set(peer, flight);
    }
    fillFlight(grid, room, above, stair, flights, occupied);
    for (const [peer, flight] of flights)
      result.push(stairOpening(`${stair.id}_${peer.name}`, link(peer), flight));
  }
  return result;
};

function roomContents(
  grid: StructureGrid,
  room: StructureRoomMeta,
  custom: ReturnType<typeof customBoxes>,
  idOf: (room: StructureRoomMeta) => string,
  old?: StructureRoomRecord,
  changed?: readonly IntVec3[],
) {
  const { from: f, to: t } = room;
  const local =
    old && changed?.filter((cell) => cell.every((n, axis) => n >= f[axis]! && n <= t[axis]!));
  return {
    ceiling:
      old && local && !local.some((cell) => cell[1] === t[1])
        ? old.ceiling
        : ceilingSpans(grid, room, grid.rooms, idOf),
    occluders: old && local && !local.length ? old.occluders : occluders(grid, room, custom),
    emitters: old?.emitters ?? emitters(grid, room.name),
    supports: old?.supports ?? supports(grid, room.name),
  };
}

export const resolveRoomGeometry = (
  grid: StructureGrid,
  catalog: StructureCatalog,
  models: Readonly<Record<string, CompiledModel>>,
  cuts: readonly StructureOpeningMeta[] = [],
  changed?: readonly IntVec3[],
  previous?: StructureGrid,
) => {
  const custom = customBoxes(grid, models);
  const idOf = (room: StructureRoomMeta): string => {
    const floor = grid.floors.find((f) => f.y === room.from[1])?.name ?? `y${room.from[1]}`;
    return `${grid.id}/${floor}/${room.name}`;
  };
  const { rooms } = grid;
  const adjacent = new Map(rooms.map((room) => [room.name, new Set<string>()]));
  const boundaries = new Map(
    rooms.map((room) => [
      room.name,
      {
        room,
        walls: SIDES.flatMap((side) => wallSpans(room, rooms, side)),
        openings: stairOpenings(grid, room, (peer) => {
          adjacent.get(peer.name)!.add(idOf(room));
          adjacent.get(room.name)!.add(idOf(peer));
          return idOf(peer);
        }),
      },
    ]),
  );
  const openings: StructureOpeningMeta[] = [];
  const add = (op: StructureOpeningMeta, authored?: StructureOpeningMeta[]) => {
    const owner = boundaries.get(op.room)!;
    for (const wall of owner.walls) {
      if (wall.side !== op.wall) continue;
      const part = clip(op, wall);
      if (!part) continue;
      const { peer } = wall;
      const record = openingRecord(grid, part, op.wall, peer ? idOf(peer) : EXTERIOR);
      const resolved = resolveRoomGlazing(catalog, grid, owner.room, part, record, !peer);
      owner.openings.push(resolved.record);
      authored?.push(
        peer && record.transmits && op.kind !== 'window' && op.kind !== 'bay_window'
          ? { ...part, connectsRooms: [op.room, peer.name] }
          : resolved.opening,
      );
      if (peer)
        boundaries
          .get(peer.name)!
          .openings.push(openingRecord(grid, part, OPPOSITE[op.wall], idOf(owner.room)));
    }
  };
  for (const op of grid.openings) add(op, openings);
  for (const cut of cuts) add(cut);
  const roomRecords = grid.rooms.map((room, i): StructureRoomRecord => {
    const [f, t] = [room.from, room.to];
    const contents = roomContents(grid, room, custom, idOf, previous?.roomRecords?.[i], changed);
    const boundary = boundaries.get(room.name)!;
    const walls = boundary.walls.map(({ side, peer, from, to }) => ({
      side,
      box: cells(from, to),
      neighbor: peer ? idOf(peer) : EXTERIOR,
    }));
    const neighbors = adjacent.get(room.name)!;
    walls.forEach(({ neighbor }) => neighbors.add(neighbor));
    neighbors.delete(EXTERIOR);
    return {
      id: idOf(room),
      acousticSpace: room.acousticSpace,
      clear: cells([f[0] + 1, f[1] + 1, f[2] + 1], [t[0] - 1, t[1] - 1, t[2] - 1]),
      slab: { box: cells(f, [t[0], f[1], t[2]]), owner: idOf(room) },
      ceiling: contents.ceiling,
      walls,
      openings: boundary.openings.sort((a, b) => compareText(a.id, b.id)),
      occluders: contents.occluders,
      adjacent: [...neighbors].sort(),
      emitters: contents.emitters,
      supports: contents.supports,
    };
  });
  return { roomRecords, openings };
};
