import { readCell, writeCell, cellIndices, type BrickField } from './bricks';
import { CUBE_FACE_FRAMES } from '../../model/scene';
import { stateParts, toBlockState, type BlockState } from '../../project/structure/block';
import type { CardinalFacing, IntVec3 } from '../../project/structure/contract';
import type { EvalState } from './ops/evalState';
import type { RoomShell, StructureRoomMeta } from './contract';
import {
  DIRS4,
  classifyRoomCell,
  isOpeningCell,
  isUnexcavated,
  visitRoomInteriorBoxes,
  visitRoomPerimeter,
  voxelAt,
  classifyFootprintCell,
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
  voxels: BrickField,
  palette: readonly (SolverPaletteEntry | null)[],
  [w, h, d]: IntVec3,
  x: number,
  y: number,
  z: number,
): SolverPaletteEntry | null => {
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return null;
  const idx = readCell(voxels, (y * d + z) * w + x);
  return idx > 0 ? palette[idx]! : null;
};

const isDiffStair = (nb: SolverPaletteEntry | null, facing: CardinalFacing, half: string) =>
  !nb || nb.descriptor.shape !== 'stair' || nb.half !== half || nb.facing !== facing;

const stairNbFacing = (
  voxels: BrickField,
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
  voxels: BrickField,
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
  voxels: BrickField,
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
  return shape === 'pane' && desc.boundary === 'transmitting' && desc.shape === 'full';
};

const connArmVal = (
  voxels: BrickField,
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
  voxels: BrickField,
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
  voxels: BrickField,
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
  const orig = voxels;
  const changed = new Map<number, number>();
  for (const idx of cellIndices(orig, 1)) {
    const v = readCell(orig, idx);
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
    changed.set(
      idx,
      internGridState(blocks, states, stateToIdx, {
        ...next,
        collision: states[v]!.collision,
        mountCollision: states[v]!.mountCollision,
      }),
    );
  }
  for (const [idx, v] of changed) writeCell(voxels, idx, v);
};

export const isRoofCapable = (desc: BlockDescriptor): boolean => {
  if (desc.solidOpaque || desc.shape === 'stair' || desc.shape === 'slab') return true;
  if (desc.shape === 'trapdoor' || desc.shape === 'door') return true;
  if (desc.shape === 'full' && desc.boundary === 'porous') return true;
  return desc.shape === 'full' && desc.boundary === 'transmitting';
};

export const isWallBarrierBlock = (block: BlockDescriptor) =>
  !block.passable || ['door', 'pane', 'wall', 'fence'].includes(block.shape);

/** The cap may occupy the top interior layer or rise above the wall plate.
 * Keep the failed columns for audit instead of deciding a second time from passability. */
const roofedRoom = (
  state: EvalState,
  room: RoomShell,
  roofs: readonly boolean[],
): StructureRoomMeta => {
  if (room.kind === 'courtyard') return { ...room, enclosed: false };
  const [width, height, depth] = state.size;
  const uncovered: number[] = [];
  let inside = false;
  visitRoomInteriorBoxes(room, [0, depth - 1], ([x0, , z0], [x1, top, z1]) => {
    inside = true;
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        let y = top;
        while (y < height && !roofs[voxelAt(state, x, y, z)]) y++;
        if (y === height) uncovered.push(z * width + x);
      }
    }
  });
  return uncovered.length ? { ...room, enclosed: false, uncovered } : { ...room, enclosed: inside };
};

const wallBreaches = (
  state: EvalState,
  room: StructureRoomMeta,
  peers: readonly StructureRoomMeta[],
  walls: readonly boolean[],
  weathering: ReadonlySet<number>,
) => {
  const [w, , d] = state.size;
  const solid = (x: number, y: number, z: number) => {
    const cell = voxelAt(state, x, y, z);
    return isUnexcavated(cell, y, state.groundY) || walls[cell];
  };
  const role = (x: number, z: number) =>
    classifyFootprintCell(x, z, room.from, room.to, room.shape);
  const targets: string[] = [];
  let count = 0;
  const exposed = (x: number, y: number, z: number) =>
    DIRS4.some(([dx, dz]) => {
      const a = x + dx,
        b = z + dz;
      return (
        role(a, b) === 'outside' &&
        !solid(a, y, b) &&
        !peers.some((peer) => peer.enclosed && classifyRoomCell(peer, a, y, b) !== 'outside')
      );
    });
  visitRoomPerimeter(room, (x, z) => {
    if (!DIRS4.some(([dx, dz]) => role(x + dx, z + dz) === 'interior')) return;
    for (let y = room.from[1] + 1; y < room.to[1]; y++) {
      if (
        solid(x, y, z) ||
        weathering.has((y * d + z) * w + x) ||
        isOpeningCell(state.openingPlan.committed, x, y, z) ||
        !exposed(x, y, z)
      )
        continue;
      count++;
      if (targets.length < 4) targets.push(`${room.name}(${x},${y},${z})`);
    }
  });
  return { count, targets };
};

export const solveRoomEnclosures = (state: EvalState): StructureRoomMeta[] => {
  if (!state.rooms.size) return [];
  const roofs = state.states.map((s, i) => i > 0 && isRoofCapable(describeBlockState(s)));
  const walls = state.states.map((s, i) => i > 0 && isWallBarrierBlock(describeBlockState(s)));
  const [w, , d] = state.size;
  const weathering = new Set(state.intentionalBreaches.map(([x, y, z]) => (y * d + z) * w + x));
  const rooms = [...state.rooms.values()].map((room) => roofedRoom(state, room, roofs));
  // An unlabelled passage only seals a wall while the room beyond it is enclosed.
  let changed;
  do {
    changed = false;
    for (const [i, room] of rooms.entries()) {
      if (!room.enclosed) continue;
      const breaches = wallBreaches(state, room, rooms, walls, weathering);
      if (!breaches.count) continue;
      rooms[i] = { ...room, enclosed: false, breaches };
      changed = true;
    }
  } while (changed);
  return rooms;
};
