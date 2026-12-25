/**
 * What a structure needs on the ground, read from its solved grid: footprint, height, and for
 * each exterior port the walk from the doorway to the edge of the footprint, where the way to the
 * street starts.
 */
import type { WorldExteriorPort } from '../../../project/world/intent';
import { CARDINAL_DIRS, transformExteriorPort, type CardinalDir, type WalkCell } from '../access';
import type { FootprintEnvelope, QuarterTurn } from '../frontage';
import type { PlacedStructure, StructureShapeGrid } from './types';

/** Cells from the street to the footprint: one stoop and one step of climb. */
const APPROACH_DEPTH = 2;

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
  /** The cell that `footprint.entryOffset` puts on the middle of the approach. */
  readonly entry: { readonly x: number; readonly z: number };
  readonly footprint: FootprintEnvelope;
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

/** Columns with a block at or below the ground layer, and those that such columns wall in. */
const bearingOf = (grid: StructureShapeGrid): StructureShape['bearing'] => {
  const [sizeX, sizeY, sizeZ] = grid.size;
  const size = sizeX * sizeZ;
  const layers = Math.min(sizeY, 1 - (grid.originY ?? 0));
  const held = new Uint8Array(size);
  for (let index = 0; index < layers * size; index += 1) {
    if (grid.voxels[index]! > 0) held[index % size] = 1;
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
const solidTicks = (grid: StructureShapeGrid, x: number, y: number, z: number): Ticks | null => {
  const [sizeX, , sizeZ] = grid.size;
  const index = grid.voxels[(y * sizeZ + z) * sizeX + x]!;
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
  let surface = 0;
  const column: Ticks[] = [];
  for (let y = 0; y < grid.size[1]; y += 1) {
    const ticks = solidTicks(grid, x, y, z);
    if (!ticks) continue;
    column.push(ticks);
    if (ticks[1] <= from + 1) surface = Math.max(surface, ticks[1]);
  }
  const blocked = column.some((ticks) => ticks[0] < surface + headroom && ticks[1] > surface);
  return blocked || surface < from - 1 ? null : surface;
};

const toEdge = (grid: StructureShapeGrid, x: number, z: number, outward: CardinalDir): number => {
  if (outward.dx !== 0) return outward.dx > 0 ? grid.size[0] - 1 - x : x;
  return outward.dz > 0 ? grid.size[2] - 1 - z : z;
};

/** Where frontage puts its entry, so that the doorway cells of the port face the approach. */
const envelope = (
  grid: StructureShapeGrid,
  edge: WalkCell,
  outward: CardinalDir,
  width: number,
): Pick<ShapePort, 'entry' | 'footprint'> => {
  const sizeX = grid.size[0];
  const sizeZ = grid.size[2];
  const lane = Math.floor(width / 2);
  const entry = { x: edge.x - outward.dz * lane, z: edge.z + outward.dx * lane };
  const along = { x: outward.dz, z: -outward.dx };
  const span = along.x !== 0 ? sizeX : sizeZ;
  const first = along.x < 0 ? 1 - sizeX : along.z < 0 ? 1 - sizeZ : 0;
  const index = along.x * entry.x + along.z * entry.z - first;
  const entryOffset = index - Math.floor((span - 1) / 2);
  const footprint = {
    sizeX,
    sizeZ,
    entryNormal: outward,
    entryWidth: width,
    approachDepth: APPROACH_DEPTH,
    entryOffset,
  };
  return { entry, footprint };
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
    ...envelope(grid, edge, outward, port.widthBlocks),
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
  const walked = [...ports]
    .filter((port) => port.exterior)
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

/** The footprint of a structure that asks for no connection: its south side faces the street. */
export const closedPort = (grid: StructureShapeGrid): ShapePort => {
  const edge = { x: Math.floor((grid.size[0] - 1) / 2), z: grid.size[2] - 1, y: 0 };
  const outward: CardinalDir = { dx: 0, dz: 1 };
  return {
    portId: '',
    edge,
    outward,
    width: 1,
    headroomTicks: 0,
    porchDepth: 0,
    porch: [],
    ...envelope(grid, edge, outward, 1),
  };
};
