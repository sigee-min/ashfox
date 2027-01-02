import { visitRoomInteriorBoxes } from '../../structure/spatial';
import type { Run } from './volume';
import { cellIndices, readCell } from '../../structure/bricks';
/**
 * What a structure needs on the ground, read from its solved grid: footprint, height, and for
 * each exterior port the walk from the doorway to the edge of the footprint, where the way to the
 * street starts.
 */
import type { WorldExteriorPort } from '../../../project/world/intent';
import { CARDINAL_DIRS, transformExteriorPort, type CardinalDir, type WalkCell } from '../access';
import type { DoorSocket, FootprintEnvelope, QuarterTurn, Waterline } from '../frontage';
import type { PlacedObject, PlacedStructure, StructureShapeGrid } from './types';

export interface ShapePort {
  readonly portId: string;
  /** Threshold on the edge of the footprint, in structure cells; `y` over the ground. */
  readonly edge: WalkCell;
  readonly outward: CardinalDir;
  readonly width: number;
  readonly headroomTicks: number;
  /** Cells between the doorway and the edge; 0 when the door swings over the open ground. */
  readonly porchDepth: number;
  /** Cells of that walk with nothing to stand on but the ground, in structure cells. */
  readonly porch: readonly { readonly x: number; readonly z: number }[];
}

export interface StructureShape {
  readonly sizeX: number;
  readonly sizeZ: number;
  readonly minTick: number;
  readonly maxTick: number;
  /** Its entrances: the exterior ports with a walk from the doorway to the edge. */
  readonly ports: readonly ShapePort[];
  /** Doors at the ground without that walk. */
  readonly shut: readonly string[];
  /** Columns that rest on the ground, in structure cells. */
  readonly bearing: readonly { readonly x: number; readonly z: number }[];
}

/** Where structure cell (x, z) lies from cell (0, 0) of the turned structure. */
export const turnedCell = (rotation: QuarterTurn, x: number, z: number) =>
  transformExteriorPort(
    { origin: { x: 0, y: 0, z: 0 }, rotation },
    {
      portId: '',
      sourceId: '',
      localThreshold: { x, y: 0, z },
      localOutward: { dx: 0, dz: 1 },
      width: 1,
      headroomTicks: 1,
      swingDepth: 0,
      stoopDepth: 1,
    },
  ).threshold;

/** The world column of a structure cell of a placed structure. */
export const worldCell = (
  { origin, rotation }: Pick<PlacedStructure, 'origin' | 'rotation'>,
  { x, z }: { readonly x: number; readonly z: number },
) => {
  const at = turnedCell(rotation, x, z);
  return { x: origin.x + at.x, z: origin.z + at.z };
};

/** Centre of the lowest occupied layer of a grid, which object delivery centres in the footprint. */
export const gridPivot = (grid: StructureShapeGrid): readonly [number, number] => {
  const [width, , depth] = grid.size;
  let minX = width,
    maxX = -1,
    minZ = depth,
    maxZ = -1,
    limit = Infinity;
  for (const i of cellIndices(grid.voxels, 1)) {
    if (i >= limit) break;
    const x = i % width,
      z = Math.floor(i / width) % depth;
    limit = (Math.floor(i / (width * depth)) + 1) * width * depth;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  return maxX < 0 ? [width / 2, depth / 2] : [(minX + maxX + 1) / 2, (minZ + maxZ + 1) / 2];
};

/** Centre of the bounds of every filled cell of a grid. */
export const gridMiddle = (grid: StructureShapeGrid): readonly [number, number] => {
  const [width, , depth] = grid.size;
  let minX = width,
    maxX = -1,
    minZ = depth,
    maxZ = -1;
  for (const i of cellIndices(grid.voxels, 1)) {
    const x = i % width,
      z = Math.floor(i / width) % depth;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  return maxX < 0 ? [width / 2, depth / 2] : [(minX + maxX + 1) / 2, (minZ + maxZ + 1) / 2];
};

const turnStep = (dx: number, dz: number, turn: number): readonly [number, number] =>
  turn === 0 ? [dx, dz] : turn === 1 ? [dz, -dx] : turn === 2 ? [-dx, -dz] : [-dz, dx];

/** World column of cell `(sx, sz)` of a grid-backed placed object, matching delivery placement. */
export const objectCell = (
  object: Pick<PlacedObject, 'anchor' | 'facing' | 'waterline'>,
  pivot: readonly [number, number],
  middle: readonly [number, number],
  sx: number,
  sz: number,
) => {
  const { dx: fx, dz: fz } = object.facing;
  const turn = fz > 0 ? 0 : fx > 0 ? 1 : fz < 0 ? 2 : 3;
  const [ox, oz] = object.waterline
    ? turnStep(pivot[0] - middle[0], pivot[1] - middle[1], turn)
    : [0, 0];
  const [rx, rz] = turnStep(sx + 0.5 - pivot[0], sz + 0.5 - pivot[1], turn);
  return {
    x: Math.floor(object.anchor[0] + ox + rx),
    z: Math.floor(object.anchor[1] + oz + rz),
  };
};

/** Columns with a block at or below the ground layer, and those that such columns wall in. */
const bearingOf = (grid: StructureShapeGrid): StructureShape['bearing'] => {
  const [sizeX, sizeY, sizeZ] = grid.size;
  const size = sizeX * sizeZ;
  const layers = Math.min(sizeY, 1 - (grid.originY ?? 0));
  const held = new Uint8Array(size);
  for (const index of cellIndices(grid.voxels, 1)) {
    if (index >= layers * size) break;
    held[index % size] = 1;
  }
  // What can be left from the edge over columns that hold nothing lies open to the land.
  const open = new Uint8Array(size);
  const next: number[] = [];
  const reach = (x: number, z: number) => {
    const at = z * sizeX + x;
    if (x < 0 || x >= sizeX || z < 0 || z >= sizeZ || held[at] || open[at]) return;
    open[at] = 1;
    next.push(at);
  };
  for (let at = 0; at < size; at += 1) {
    const x = at % sizeX;
    const z = Math.floor(at / sizeX);
    if (x === 0 || z === 0 || x === sizeX - 1 || z === sizeZ - 1) reach(x, z);
  }
  for (let at = next.pop(); at !== undefined; at = next.pop()) {
    const x = at % sizeX;
    const z = Math.floor(at / sizeX);
    for (const { dx, dz } of CARDINAL_DIRS) reach(x + dx, z + dz);
  }
  return [...open.keys()].flatMap((at) =>
    open[at] ? [] : [{ x: at % sizeX, z: Math.floor(at / sizeX) }],
  );
};

type Ticks = readonly [number, number];

/** The ticks that the block in a cell fills for a walker, or null. */
const solidTicks = (grid: StructureShapeGrid, index: number, y: number): Ticks | null => {
  if (index <= 0) return null;
  const state = grid.states[index]!;
  const { shape, passable } = state.descriptor;
  if (passable || shape === 'door') return null;
  const base = 2 * ((grid.originY ?? 0) + y);
  const top = state.properties?.type === 'top' || state.properties?.half === 'top';
  if (shape === 'slab') return top ? [base + 1, base + 2] : [base, base + 1];
  return shape === 'stair' && !top ? [base, base + 1] : [base, base + 2];
};

/** The walking surface of a column one step from tick `from`, or null when it cannot be taken. */
const stepTo = (
  grid: StructureShapeGrid,
  x: number,
  z: number,
  from: number,
  headroom: number,
): number | null => {
  let surface = -Infinity;
  let ground = 0;
  const [width, height, depth] = grid.size;
  const column: Ticks[] = [];
  for (let y = 0; y < height; y += 1) {
    const index = readCell(grid.voxels, (y * depth + z) * width + x);
    // Explicit air excavates the column too. Unwritten cells leave the terrain intact.
    if (index >= 0) ground = Math.min(ground, 2 * (y + (grid.originY ?? 0)));
    const ticks = solidTicks(grid, index, y);
    if (!ticks) continue;
    column.push(ticks);
    if (ticks[1] <= from + 1) surface = Math.max(surface, ticks[1]);
  }
  if (ground > from + 1) return null;
  surface = Math.max(surface, ground);
  const blocked = column.some((ticks) => ticks[0] < surface + headroom && ticks[1] > surface);
  return blocked || surface < from - 1 ? null : surface;
};

const toEdge = (grid: StructureShapeGrid, x: number, z: number, outward: CardinalDir): number => {
  if (outward.dx !== 0) return outward.dx > 0 ? grid.size[0] - 1 - x : x;
  return outward.dz > 0 ? grid.size[2] - 1 - z : z;
};

const shapePort = (grid: StructureShapeGrid, port: WorldExteriorPort): ShapePort | null => {
  const outward = port.outward;
  // The port counts its tick from the lowest corner of the grid, which a basement puts below.
  const [x, tick, z] = port.cell;
  const porchDepth = toEdge(grid, x, z, outward);
  let surface = 2 * (grid.originY ?? 0) + tick;
  const porch: ShapePort['porch'][number][] = [];
  for (let step = 1; step <= porchDepth; step += 1) {
    const lanes = new Set<number | null>();
    for (let lane = 0; lane < port.widthBlocks; lane += 1) {
      const atX = x + outward.dx * step - outward.dz * lane;
      const atZ = z + outward.dz * step + outward.dx * lane;
      const reached = stepTo(grid, atX, atZ, surface, port.heightTicks);
      lanes.add(reached);
      if (reached === 0) porch.push({ x: atX, z: atZ });
    }
    const [next] = lanes;
    if (lanes.size > 1 || next === null || next === undefined) return null;
    surface = next;
  }
  const edge = { x: x + outward.dx * porchDepth, z: z + outward.dz * porchDepth, y: surface };
  return {
    portId: port.id,
    edge,
    outward,
    width: port.widthBlocks,
    headroomTicks: port.heightTicks,
    porchDepth,
    porch,
  };
};

/**
 * A door with a whole person's height under its sill opens from an upper floor; any other
 * exterior door is an entrance. Ports come nearest to the ground first, then in ID order.
 */
export const shapeOf = (
  grid: StructureShapeGrid,
  ports: readonly WorldExteriorPort[],
): StructureShape => {
  const originY = grid.originY ?? 0;
  const lintel = Math.min(...ports.filter((p) => p.exterior).map((p) => p.cell[1] + p.heightTicks));
  const walked = [...ports]
    .filter((port) => port.exterior && port.cell[1] < lintel)
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((port) => ({ port, shaped: shapePort(grid, port) }));
  return {
    sizeX: grid.size[0],
    sizeZ: grid.size[2],
    minTick: 2 * originY,
    maxTick: 2 * (originY + grid.size[1]),
    bearing: bearingOf(grid),
    ports: walked
      .flatMap(({ shaped }) => shaped ?? [])
      .sort((left, right) => Math.abs(left.edge.y) - Math.abs(right.edge.y)),
    shut: walked.flatMap(({ port, shaped }) =>
      !shaped && 2 * originY + port.cell[1] < port.heightTicks ? [port.id] : [],
    ),
  };
};

const socketOf = (port: ShapePort): DoorSocket => ({
  portId: port.portId,
  x: port.edge.x,
  z: port.edge.z,
  y: port.edge.y,
  outward: port.outward,
  width: port.width,
  headroomTicks: port.headroomTicks,
  swings: port.porchDepth === 0,
});

/**
 * The footprint as frontage sets it: the side of `front` to the street, else the south side. Its
 * doors are all the entrances, `front` first; a house that is not `walked` has none.
 */
export const envelopeOf = (
  shape: StructureShape,
  front: ShapePort | undefined,
  walked: boolean,
  plinth: number,
  waterline?: Waterline,
): FootprintEnvelope => {
  const doors = walked && front ? [front, ...shape.ports.filter((port) => port !== front)] : [];
  const { sizeX, sizeZ } = shape;
  const face: CardinalDir = front?.outward ?? { dx: 0, dz: 1 };
  return {
    sizeX,
    sizeZ,
    heightTicks: shape.maxTick,
    face,
    doors: doors.map(socketOf),
    plinth,
    waterline,
  };
};

/** Local half-open tick runs. Only solids carry attachments or obstruct a walk. */
export type SiteColumn = { x: number; z: number; solids: Run[]; reserved: Run[] };
const shapes = new WeakMap<StructureShapeGrid, ReturnType<typeof compileColumns>>();

function compileColumns(grid: StructureShapeGrid) {
  const [width, , depth] = grid.size;
  const base = 2 * (grid.originY ?? 0);
  const columns = new Map<number, SiteColumn>();
  function column(key: number) {
    let c = columns.get(key);
    if (!c) {
      c = { x: key % width, z: Math.floor(key / width), solids: [], reserved: [] };
      columns.set(key, c);
    }
    return c;
  }
  let top = -Infinity;
  for (const i of cellIndices(grid.voxels, 1)) {
    const key = i % (width * depth);
    const y = Math.floor(i / (width * depth));
    const ticks = solidTicks(grid, readCell(grid.voxels, i), y);
    const c = column(key);
    // Doors and passable blocks still own their cells, but cannot carry a mount.
    const [low, high] = ticks ?? [base + 2 * y, base + 2 * y + 2];
    const runs = ticks ? c.solids : c.reserved;
    const last = runs.at(-1);
    if (last?.high === low) runs[runs.length - 1] = { low: last.low, high };
    else runs.push({ low, high });
    top = Math.max(top, high);
  }
  for (const room of grid.rooms) {
    if (!room.enclosed) continue;
    visitRoomInteriorBoxes(room, [0, depth - 1], ([x0, y0, z0], [x1, y1, z1]) => {
      const air = { low: base + 2 * y0, high: base + 2 * (y1 + 1) };
      for (let z = z0; z <= z1; z++)
        for (let x = x0; x <= x1; x++) column(z * width + x).reserved.push(air);
    });
  }
  return { columns, base, top };
}

export function structureColumns(grid: StructureShapeGrid) {
  let cached = shapes.get(grid);
  if (!cached) shapes.set(grid, (cached = compileColumns(grid)));
  return cached;
}

export function localCell(site: PlacedStructure, x: number, z: number) {
  return turnedCell(((4 - site.rotation) % 4) as QuarterTurn, x - site.origin.x, z - site.origin.z);
}

export function placedSolids(
  grid: StructureShapeGrid,
  site: PlacedStructure,
  x: number,
  z: number,
) {
  const p = localCell(site, x, z);
  const width = grid.size[0];
  if (p.x < 0 || p.x >= width) return [];
  const c = structureColumns(grid).columns.get(p.z * width + p.x);
  const y = site.origin.y;
  return c?.solids.map((r) => ({ low: r.low + y, high: r.high + y })) ?? [];
}
