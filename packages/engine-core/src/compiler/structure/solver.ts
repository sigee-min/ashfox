import type { CardinalFacing, IntVec3 } from '../../project/structure/contract';
import { formatBlockState, parseBlockState } from '../../project/structure/state';
import type { StructureOpeningMeta, StructureRoomMeta } from './contract';
import { OPPOSITE } from './gridQuery';
import { classifyFootprintCell } from './ops/octagon';
import { describeBlockState, type BlockDescriptor } from './tiles/blocks';

const DIRS: Readonly<Record<CardinalFacing, readonly [number, number]>> = {
  north: [0, -1],
  east: [1, 0],
  south: [0, 1],
  west: [-1, 0],
};
const TURN_LEFT: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'west',
  west: 'south',
  south: 'east',
  east: 'north',
};
const TURN_RIGHT: Readonly<Record<CardinalFacing, CardinalFacing>> = {
  north: 'east',
  east: 'south',
  south: 'west',
  west: 'north',
};

const readFacing = (props: Readonly<Record<string, string>>): CardinalFacing => {
  const f = props.facing;
  return f === 'south' || f === 'east' || f === 'west' ? f : 'north';
};

interface SolverPaletteEntry {
  readonly name: string;
  readonly properties: Readonly<Record<string, string>>;
  readonly facing: CardinalFacing;
  readonly half: string;
  readonly descriptor: BlockDescriptor;
}

const buildPaletteTable = (states: readonly string[]): readonly (SolverPaletteEntry | null)[] =>
  states.map((raw, idx) => {
    if (idx === 0) return null;
    const { name, properties } = parseBlockState(raw);
    return {
      name,
      properties,
      facing: readFacing(properties),
      half: properties.half ?? 'bottom',
      descriptor: describeBlockState(raw),
    };
  });

const paletteAt = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  [w, h, d]: IntVec3,
  x: number,
  y: number,
  z: number,
): SolverPaletteEntry | null => {
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return null;
  const idx = voxels[(y * d + z) * w + x]!;
  return idx > 0 ? palette[idx]! : null;
};

const isDifferentStair = (
  neighbor: SolverPaletteEntry | null,
  facing: CardinalFacing,
  half: string,
): boolean =>
  !neighbor ||
  neighbor.descriptor.shape !== 'stair' ||
  neighbor.half !== half ||
  neighbor.facing !== facing;

const checkStairNeighbor = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  dir: CardinalFacing,
  half: string,
): CardinalFacing | null => {
  const [dx, dz] = DIRS[dir];
  const neighbor = paletteAt(voxels, palette, size, x + dx, y, z + dz);
  if (!neighbor || neighbor.descriptor.shape !== 'stair' || neighbor.half !== half) return null;
  return neighbor.facing;
};

const isDifferentOrCoveredStair = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
  half: string,
): boolean => {
  const neighbor = paletteAt(voxels, palette, size, x, y, z);
  if (isDifferentStair(neighbor, facing, half)) return true;
  if (half !== 'bottom') return false;
  const above = paletteAt(voxels, palette, size, x, y + 1, z);
  return Boolean(
    above && (above.descriptor.shape === 'stair' || above.descriptor.shape === 'slab'),
  );
};

const resolveInnerStairShape = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
  half: string,
): string | null => {
  const left = TURN_LEFT[facing];
  const right = TURN_RIGHT[facing];
  const frontFacing = checkStairNeighbor(voxels, palette, size, x, y, z, OPPOSITE[facing], half);
  if (frontFacing === left) {
    const [lx, lz] = DIRS[left];
    if (isDifferentOrCoveredStair(voxels, palette, size, x + lx, y, z + lz, facing, half))
      return 'inner_left';
  }
  if (frontFacing === right) {
    const [rx, rz] = DIRS[right];
    if (isDifferentOrCoveredStair(voxels, palette, size, x + rx, y, z + rz, facing, half))
      return 'inner_right';
  }
  return null;
};

const resolveOuterStairShape = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
  half: string,
): string | null => {
  const left = TURN_LEFT[facing];
  const right = TURN_RIGHT[facing];
  const frontFacing = checkStairNeighbor(voxels, palette, size, x, y, z, OPPOSITE[facing], half);
  if (frontFacing === left || frontFacing === right) return null;
  const backFacing = checkStairNeighbor(voxels, palette, size, x, y, z, facing, half);
  if (backFacing === left) {
    const [rx, rz] = DIRS[right];
    if (isDifferentStair(paletteAt(voxels, palette, size, x + rx, y, z + rz), facing, half))
      return 'outer_left';
  }
  if (backFacing === right) {
    const [lx, lz] = DIRS[left];
    if (isDifferentStair(paletteAt(voxels, palette, size, x + lx, y, z + lz), facing, half))
      return 'outer_right';
  }
  return null;
};

const resolveStairShape = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
  half: string,
): string =>
  resolveInnerStairShape(voxels, palette, size, x, y, z, facing, half) ??
  resolveOuterStairShape(voxels, palette, size, x, y, z, facing, half) ??
  'straight';

type ConnectionShape = 'fence' | 'wall' | 'pane';

/** Connection rules consume the same closed catalog used by rendering and physics. */
const connects = (shape: ConnectionShape, neighbor: SolverPaletteEntry | null): boolean => {
  if (!neighbor) return false;
  const desc = neighbor.descriptor;
  if (desc.solidOpaque || desc.shape === shape) return true;
  if (shape === 'wall') return desc.shape === 'pane';
  return shape === 'pane' && neighbor.name === 'minecraft:glass';
};

const wallPost = (
  { north, east, south, west }: Readonly<Record<CardinalFacing, string>>,
  aboveSolid: boolean,
): string => {
  const on = (v: string): boolean => v === 'low' || v === 'tall';
  const [n, e, s, w] = [north, east, south, west].map(on);
  const straight = n === s && e === w && n !== e;
  return String(aboveSolid || !straight);
};

const resolveConnectionState = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  entry: SolverPaletteEntry,
  shape: ConnectionShape,
): string => {
  const aboveSolid = shape === 'wall' && paletteAt(voxels, palette, size, x, y + 1, z) !== null;
  const armVal = (dir: CardinalFacing): string => {
    const explicit = entry.properties[dir];
    if (explicit !== undefined) return explicit;
    const [dx, dz] = DIRS[dir];
    const connected = connects(shape, paletteAt(voxels, palette, size, x + dx, y, z + dz));
    if (shape !== 'wall') return String(connected);
    return connected ? (aboveSolid ? 'tall' : 'low') : 'none';
  };
  const north = armVal('north');
  const east = armVal('east');
  const south = armVal('south');
  const west = armVal('west');
  const properties = { ...entry.properties, north, east, south, west };
  if (shape !== 'wall') return formatBlockState({ name: entry.name, properties });
  const up = entry.properties.up ?? wallPost(properties, aboveSolid);
  return formatBlockState({ name: entry.name, properties: { ...properties, up } });
};

type SolverShape = 'stair' | ConnectionShape;

const solverShape = (entry: SolverPaletteEntry | null): SolverShape | null => {
  if (!entry) return null;
  const { shape } = entry.descriptor;
  if (shape === 'stair') {
    const current = entry.properties.shape;
    return current && current !== 'straight' ? null : shape;
  }
  return shape === 'fence' || shape === 'wall' || shape === 'pane' ? shape : null;
};

const resolvePostVoxelState = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  entry: SolverPaletteEntry,
  shape: SolverShape,
): string => {
  if (shape === 'stair') {
    const stairShape = resolveStairShape(voxels, palette, size, x, y, z, entry.facing, entry.half);
    return formatBlockState({
      name: entry.name,
      properties: {
        ...entry.properties,
        facing: entry.facing,
        half: entry.half,
        shape: stairShape,
      },
    });
  }
  return resolveConnectionState(voxels, palette, size, x, y, z, entry, shape);
};

export const solveBlockConnections = (
  voxels: Int32Array,
  states: string[],
  stateToIdx: Map<string, number>,
  size: IntVec3,
): void => {
  const palette = buildPaletteTable(states);
  if (!palette.some(solverShape)) return;
  const [w, _h, d] = size;
  const origVoxels = voxels.slice();
  const ensureIdx = (s: string): number => {
    const existing = stateToIdx.get(s);
    if (existing !== undefined) return existing;
    const idx = states.length;
    states.push(s);
    stateToIdx.set(s, idx);
    return idx;
  };
  for (let idx = 0; idx < origVoxels.length; idx += 1) {
    const v = origVoxels[idx]!;
    const entry = v > 0 ? palette[v]! : null;
    const shape = solverShape(entry);
    if (!entry || !shape) continue;
    const x = idx % w;
    const z = Math.floor(idx / w) % d;
    const y = Math.floor(idx / (w * d));
    const next = resolvePostVoxelState(origVoxels, palette, size, x, y, z, entry, shape);
    voxels[idx] = ensureIdx(next);
  }
};

export const resolveOpeningConnections = (
  openings: readonly StructureOpeningMeta[],
  rooms: readonly StructureRoomMeta[],
): readonly StructureOpeningMeta[] =>
  openings.map((opening) => {
    if (opening.kind === 'window' || opening.kind === 'bay_window' || opening.connectsRooms)
      return opening;
    const [dx, dz] = DIRS[opening.wall];
    const px = Math.floor((opening.from[0] + opening.to[0]) / 2) + dx;
    const py = opening.from[1];
    const pz = Math.floor((opening.from[2] + opening.to[2]) / 2) + dz;
    const other = rooms.find(
      (r) =>
        r.name !== opening.room &&
        px >= r.from[0] &&
        px <= r.to[0] &&
        py >= r.from[1] &&
        py <= r.to[1] &&
        pz >= r.from[2] &&
        pz <= r.to[2],
    );
    return other ? { ...opening, connectsRooms: [opening.room, other.name] } : opening;
  });

const isColumnCovered = (
  voxels: Int32Array,
  size: IntVec3,
  x: number,
  yStart: number,
  z: number,
): boolean => {
  const [w, h, d] = size;
  for (let y = yStart; y < h; y += 1) {
    if (voxels[(y * d + z) * w + x]! > 0) return true;
  }
  return false;
};

const isRoomEnclosed = (room: StructureRoomMeta, voxels: Int32Array, size: IntVec3): boolean => {
  if (room.kind === 'courtyard') return false;
  let covered = 0;
  let total = 0;
  for (let z = room.from[2] + 1; z <= room.to[2] - 1; z += 1) {
    for (let x = room.from[0] + 1; x <= room.to[0] - 1; x += 1) {
      if (classifyFootprintCell(x, z, room.from, room.to, room.shape) !== 'interior') continue;
      total += 1;
      if (isColumnCovered(voxels, size, x, room.to[1], z)) covered += 1;
    }
  }
  return total > 0 && covered / total >= 0.85;
};

export const resolveRoomEnclosure = (
  rooms: readonly StructureRoomMeta[],
  voxels: Int32Array,
  size: IntVec3,
): readonly StructureRoomMeta[] =>
  rooms.map((room) => ({ ...room, enclosed: isRoomEnclosed(room, voxels, size) }));
