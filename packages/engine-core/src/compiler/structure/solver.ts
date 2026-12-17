import { CUBE_FACE_FRAMES } from '../../model/scene';
import { stateParts, toBlockState, type BlockState } from '../../project/structure/block';
import type { CardinalFacing, IntVec3 } from '../../project/structure/contract';
import type { StructureOpeningMeta, StructureRoomMeta } from './contract';
import {
  classifyFootprintCell,
  classifyRoomCell,
  OPPOSITE,
  readFacing,
  TURN_LEFT,
  TURN_RIGHT,
} from './spatial';
import {
  describeBlockState,
  internGridState,
  type BlockCatalog,
  type BlockDescriptor,
  type GridState,
} from './tiles';

// --- Post-eval block connection, opening & room enclosure solver ---

interface SolverPaletteEntry {
  readonly name: string;
  readonly sourceNamespace: BlockState['sourceNamespace'];
  readonly properties: Readonly<Record<string, string>>;
  readonly facing: CardinalFacing;
  readonly half: string;
  readonly descriptor: BlockDescriptor;
}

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

const isDiffStair = (nb: SolverPaletteEntry | null, facing: CardinalFacing, half: string) =>
  !nb || nb.descriptor.shape !== 'stair' || nb.half !== half || nb.facing !== facing;

const stairNbFacing = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  dir: CardinalFacing,
  half: string,
): CardinalFacing | null => {
  const [dx, , dz] = CUBE_FACE_FRAMES[dir].normal;
  const nb = paletteAt(voxels, palette, size, x + dx, y, z + dz);
  return nb && nb.descriptor.shape === 'stair' && nb.half === half ? nb.facing : null;
};

const isDiffOrCoveredStair = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  facing: CardinalFacing,
  half: string,
): boolean => {
  if (isDiffStair(paletteAt(voxels, palette, size, x, y, z), facing, half)) return true;
  if (half !== 'bottom') return false;
  const above = paletteAt(voxels, palette, size, x, y + 1, z);
  return Boolean(
    above && (above.descriptor.shape === 'stair' || above.descriptor.shape === 'slab'),
  );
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
): 'straight' | 'inner_left' | 'inner_right' | 'outer_left' | 'outer_right' => {
  const [left, right] = [TURN_LEFT[facing], TURN_RIGHT[facing]];
  const front = stairNbFacing(voxels, palette, size, x, y, z, OPPOSITE[facing], half);
  if (front === left || front === right) {
    const [dx, , dz] = CUBE_FACE_FRAMES[front].normal;
    return isDiffOrCoveredStair(voxels, palette, size, x + dx, y, z + dz, facing, half)
      ? front === left
        ? 'inner_left'
        : 'inner_right'
      : 'straight';
  }
  const back = stairNbFacing(voxels, palette, size, x, y, z, facing, half);
  if (back !== left && back !== right) return 'straight';
  const [dx, , dz] = CUBE_FACE_FRAMES[OPPOSITE[back]].normal;
  if (!isDiffStair(paletteAt(voxels, palette, size, x + dx, y, z + dz), facing, half))
    return 'straight';
  return back === left ? 'outer_left' : 'outer_right';
};

type ConnShape = 'fence' | 'wall' | 'pane';

const connMatches = (shape: ConnShape, nb: SolverPaletteEntry | null): boolean => {
  if (!nb) return false;
  const desc = nb.descriptor;
  if (desc.solidOpaque || desc.shape === shape) return true;
  if (shape === 'wall') return desc.shape === 'pane';
  return shape === 'pane' && desc.material === 'glass' && desc.shape === 'full';
};

const connArmVal = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  entry: SolverPaletteEntry,
  shape: ConnShape,
  aboveSolid: boolean,
  dir: CardinalFacing,
): string => {
  if (entry.properties[dir] !== undefined) return entry.properties[dir]!;
  const [dx, , dz] = CUBE_FACE_FRAMES[dir].normal;
  const ok = connMatches(shape, paletteAt(voxels, palette, size, x + dx, y, z + dz));
  return shape !== 'wall' ? String(ok) : ok ? (aboveSolid ? 'tall' : 'low') : 'none';
};

const resolveConnState = (
  voxels: Int32Array,
  palette: readonly (SolverPaletteEntry | null)[],
  size: IntVec3,
  x: number,
  y: number,
  z: number,
  entry: SolverPaletteEntry,
  shape: ConnShape,
): BlockState => {
  const aboveSolid = shape === 'wall' && paletteAt(voxels, palette, size, x, y + 1, z) !== null;
  const arm = (dir: CardinalFacing) =>
    connArmVal(voxels, palette, size, x, y, z, entry, shape, aboveSolid, dir);
  const [north, east, south, west] = [arm('north'), arm('east'), arm('south'), arm('west')];
  const properties = { ...entry.properties, north, east, south, west };
  if (shape !== 'wall')
    return toBlockState({ name: entry.name, properties }, entry.sourceNamespace);
  const on = (v: string) => v === 'low' || v === 'tall';
  const straight = on(north) === on(south) && on(east) === on(west) && on(north) !== on(east);
  const up = entry.properties.up ?? String(aboveSolid || !straight);
  return toBlockState(
    { name: entry.name, properties: { ...properties, up } },
    entry.sourceNamespace,
  );
};

const solverShapeOf = (entry: SolverPaletteEntry | null): 'stair' | ConnShape | null => {
  if (!entry) return null;
  const { shape } = entry.descriptor;
  if (shape === 'stair')
    return entry.properties.shape && entry.properties.shape !== 'straight' ? null : shape;
  return shape === 'fence' || shape === 'wall' || shape === 'pane' ? shape : null;
};

export const solveBlockConnections = (
  blocks: BlockCatalog,
  voxels: Int32Array,
  states: GridState[],
  stateToIdx: Map<string, number>,
  size: IntVec3,
): void => {
  const palette = states.map((raw, idx): SolverPaletteEntry | null => {
    if (idx === 0) return null;
    const { name, properties } = stateParts(raw);
    return {
      name,
      sourceNamespace: raw.sourceNamespace,
      properties,
      facing: readFacing(properties),
      half: properties.half ?? 'bottom',
      descriptor: describeBlockState(raw),
    };
  });
  if (!palette.some(solverShapeOf)) return;
  const [w, , d] = size;
  const orig = voxels.slice();
  for (let idx = 0; idx < orig.length; idx += 1) {
    const v = orig[idx]!;
    const entry = v > 0 ? palette[v]! : null;
    const shape = solverShapeOf(entry);
    if (!entry || !shape) continue;
    const [x, z, y] = [idx % w, Math.floor(idx / w) % d, Math.floor(idx / (w * d))];
    const next =
      shape === 'stair'
        ? toBlockState(
            {
              name: entry.name,
              properties: {
                ...entry.properties,
                facing: entry.facing,
                half: entry.half,
                shape: resolveStairShape(orig, palette, size, x, y, z, entry.facing, entry.half),
              },
            },
            entry.sourceNamespace,
          )
        : resolveConnState(orig, palette, size, x, y, z, entry, shape);
    voxels[idx] = internGridState(blocks, states, stateToIdx, next);
  }
};

export const resolveOpeningConnections = (
  openings: readonly StructureOpeningMeta[],
  rooms: readonly StructureRoomMeta[],
): readonly StructureOpeningMeta[] =>
  openings.map((opening) => {
    if (opening.kind === 'window' || opening.kind === 'bay_window' || opening.connectsRooms)
      return opening;
    const [dx, , dz] = CUBE_FACE_FRAMES[opening.wall].normal;
    const [px, py, pz] = [
      Math.floor((opening.from[0] + opening.to[0]) / 2) + dx,
      opening.from[1],
      Math.floor((opening.from[2] + opening.to[2]) / 2) + dz,
    ];
    const other = rooms.find(
      (room) => room.name !== opening.room && classifyRoomCell(room, px, py, pz) !== 'outside',
    );
    return other ? { ...opening, connectsRooms: [opening.room, other.name] } : opening;
  });

export const isRoomEnclosed = (
  room: StructureRoomMeta,
  voxels: Int32Array,
  [w, h, d]: IntVec3,
): boolean => {
  if (room.kind === 'courtyard') return false;
  let [covered, total] = [0, 0];
  for (let z = room.from[2] + 1; z <= room.to[2] - 1; z += 1) {
    for (let x = room.from[0] + 1; x <= room.to[0] - 1; x += 1) {
      if (classifyFootprintCell(x, z, room.from, room.to, room.shape) !== 'interior') continue;
      total += 1;
      for (let y = room.to[1]; y < h; y += 1) {
        if (voxels[(y * d + z) * w + x]! > 0) {
          covered += 1;
          break;
        }
      }
    }
  }
  return total > 0 && covered / total >= 0.85;
};
