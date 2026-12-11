import { round2, round4 } from '@ashfox/internal-contracts';
import type { StructureGrid } from '../../compiler/structure/contract';
import {
  isStandCell,
  MAX_STEP_HEIGHT,
  physicsStates,
  stepRise,
  type PhysicsState,
} from '../../compiler/structure/meta/blockPhysics';
import {
  classifyFootprintCell,
  classifyRoomCell,
  isEnclosedRoom,
} from '../../compiler/structure/ops/octagon';
import type { BlockDescriptor } from '../../compiler/structure/tiles/blocks';
import type { PaletteStateMeta } from './paletteMeta';
import { evaluateGridStairGates } from './stairGates';

export interface CirculationResult {
  readonly walkableCells: number;
  readonly reachableCells: number;
  readonly walkableReachRatio: number;
  readonly avgInteriorHeadroom: number;
  readonly accessibleDoorways: number;
  readonly unreachableRooms: readonly string[];
  readonly unreachableFloors: readonly string[];
  readonly verticalConnectors: number;
  readonly stairEntryBlocked: readonly string[];
  readonly stairExitBlocked: readonly string[];
  readonly doorToStairDisconnected: readonly string[];
}

const CARDINAL_DX = [1, -1, 0, 0] as const;
const CARDINAL_DZ = [0, 0, 1, -1] as const;

const isPassableAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const w = grid.size[0];
  const h = grid.size[1];
  const d = grid.size[2];
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const st = grid.voxels[(y * d + z) * w + x]!;
  return st <= 0 || paletteMeta[st]!.isPassable;
};

const PHYSICS_CACHE = new WeakMap<
  readonly PaletteStateMeta[],
  { readonly descs: readonly BlockDescriptor[]; readonly states: readonly PhysicsState[] }
>();

const physicsOf = (grid: StructureGrid, paletteMeta: readonly PaletteStateMeta[]) => {
  let hit = PHYSICS_CACHE.get(paletteMeta);
  if (!hit) {
    hit = { descs: paletteMeta.map((m) => m.descriptor), states: physicsStates(grid.states) };
    PHYSICS_CACHE.set(paletteMeta, hit);
  }
  return hit;
};

const canStandAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => isStandCell(grid, physicsOf(grid, paletteMeta).descs, x, y, z);

/**
 * Climbing a ladder needs no step and outdoor ground may take a one-block hop; inside the
 * envelope every rise must stay within the walking step of the collider surfaces.
 */
const isStepUpAllowed = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  cx: number,
  cy: number,
  cz: number,
  nx: number,
  nz: number,
): boolean => {
  const w = grid.size[0];
  const d = grid.size[2];
  if (!isPassableAt(grid, paletteMeta, cx, cy + 2, cz)) return false;
  const st = grid.voxels[(cy * d + nz) * w + nx]!;
  if (st <= 0) return false;
  if (paletteMeta[st]!.isLadder || interiorMask[(cy * d + cz) * w + cx] === 0) return true;
  const { descs, states } = physicsOf(grid, paletteMeta);
  return stepRise(grid, descs, states, [cx, cy, cz], nx, nz, 1) <= MAX_STEP_HEIGHT;
};

const enqueueNeighbor = (
  nx: number,
  ny: number,
  nz: number,
  w: number,
  d: number,
  visited: Uint8Array,
  queue: number[],
): void => {
  const next = (ny * d + nz) * w + nx;
  if (visited[next] !== 0) return;
  visited[next] = 1;
  queue.push(next);
};

const expandCapsuleNeighbors = (s: GroundApproachState, cur: number): void => {
  const { grid, paletteMeta, interiorMask, visited, queue } = s;
  const w = grid.size[0];
  const d = grid.size[2];
  const cx = cur % w;
  const cz = ((cur / w) | 0) % d;
  const cy = (cur / (w * d)) | 0;
  const curSt = grid.voxels[cur]!;
  const isLadder = curSt > 0 && paletteMeta[curSt]!.isLadder;
  if (isLadder) {
    if (canStandAt(grid, paletteMeta, cx, cy + 1, cz))
      enqueueNeighbor(cx, cy + 1, cz, w, d, visited, queue);
    if (canStandAt(grid, paletteMeta, cx, cy - 1, cz))
      enqueueNeighbor(cx, cy - 1, cz, w, d, visited, queue);
  }
  for (let dir = 0; dir < 4; dir += 1) {
    const nx = cx + CARDINAL_DX[dir]!;
    const nz = cz + CARDINAL_DZ[dir]!;
    if (canStandAt(grid, paletteMeta, nx, cy, nz)) {
      enqueueNeighbor(nx, cy, nz, w, d, visited, queue);
    } else if (
      canStandAt(grid, paletteMeta, nx, cy + 1, nz) &&
      isStepUpAllowed(grid, paletteMeta, interiorMask, cx, cy, cz, nx, nz)
    ) {
      enqueueNeighbor(nx, cy + 1, nz, w, d, visited, queue);
    } else if (
      isPassableAt(grid, paletteMeta, nx, cy + 1, nz) &&
      canStandAt(grid, paletteMeta, nx, cy - 1, nz)
    ) {
      enqueueNeighbor(nx, cy - 1, nz, w, d, visited, queue);
    }
  }
  expandGroundReturn(s, cx, cy, cz, isLadder);
};

// Floor and ceiling openings within the inner footprint are not exterior entry seeds.
// Unlike the enclosed air mask, the envelope includes both vertical boundary layers.
const isInsideEnclosedRoomEnvelope = (
  grid: StructureGrid,
  x: number,
  y: number,
  z: number,
): boolean =>
  grid.rooms.some(
    (r) =>
      isEnclosedRoom(r) &&
      classifyRoomCell(r, x, y, z) !== 'outside' &&
      classifyFootprintCell(x, z, r.from, r.to, r.shape) === 'interior',
  );

interface GroundApproachState {
  readonly grid: StructureGrid;
  readonly paletteMeta: readonly PaletteStateMeta[];
  readonly interiorMask: Uint8Array;
  readonly groundY: number;
  readonly groundSeen: Uint8Array;
  readonly groundQueue: number[];
  readonly visited: Uint8Array;
  readonly queue: number[];
}

const isDoorAt = (s: GroundApproachState, x: number, y: number, z: number): boolean => {
  const st = s.grid.voxels[(y * s.grid.size[2] + z) * s.grid.size[0] + x]!;
  return st > 0 && s.paletteMeta[st]!.isDoor;
};

const isExteriorCell = (s: GroundApproachState, x: number, y: number, z: number): boolean =>
  s.interiorMask[(y * s.grid.size[2] + z) * s.grid.size[0] + x] === 0 &&
  !isInsideEnclosedRoomEnvelope(s.grid, x, y, z);

const isOpenGround = (s: GroundApproachState, x: number, z: number): boolean => {
  const [w, h, d] = s.grid.size;
  const y = s.groundY;
  return (
    x >= 0 &&
    x < w &&
    z >= 0 &&
    z < d &&
    y < h - 1 &&
    !isDoorAt(s, x, y, z) &&
    isExteriorCell(s, x, y, z) &&
    isPassableAt(s.grid, s.paletteMeta, x, y, z) &&
    isPassableAt(s.grid, s.paletteMeta, x, y + 1, z)
  );
};

const pushGroundCol = (s: GroundApproachState, x: number, z: number): void => {
  const col = z * s.grid.size[0] + x;
  if (s.groundSeen[col] !== 0) return;
  s.groundSeen[col] = 1;
  s.groundQueue.push(col);
};

const seedIfGroundCell = (s: GroundApproachState, x: number, y: number, z: number): void => {
  if (!canStandAt(s.grid, s.paletteMeta, x, y, z)) return;
  if (isExteriorCell(s, x, y, z) || isDoorAt(s, x, y, z)) {
    enqueueNeighbor(x, y, z, s.grid.size[0], s.grid.size[2], s.visited, s.queue);
  }
};

const approachGroundCol = (s: GroundApproachState, x: number, z: number, stepUp: boolean): void => {
  if (isOpenGround(s, x, z)) pushGroundCol(s, x, z);
  if (s.groundY >= 1) seedIfGroundCell(s, x, s.groundY, z);
  if (stepUp) seedIfGroundCell(s, x, s.groundY + 1, z);
};

const expandGroundReturn = (
  s: GroundApproachState,
  cx: number,
  cy: number,
  cz: number,
  isLadder: boolean,
): void => {
  if (cy !== s.groundY && cy !== s.groundY + 1) return;
  const isDrop = cy === s.groundY + 1;
  if (isDrop && isLadder && isOpenGround(s, cx, cz)) pushGroundCol(s, cx, cz);
  for (let dir = 0; dir < 4; dir += 1) {
    const nx = cx + CARDINAL_DX[dir]!;
    const nz = cz + CARDINAL_DZ[dir]!;
    if (isDrop && !isPassableAt(s.grid, s.paletteMeta, nx, cy + 1, nz)) continue;
    if (isOpenGround(s, nx, nz)) pushGroundCol(s, nx, nz);
  }
};

const expandGroundCol = (s: GroundApproachState, col: number): void => {
  const [w, _h, d] = s.grid.size;
  const [cx, cz] = [col % w, (col / w) | 0];
  const stepUp = isPassableAt(s.grid, s.paletteMeta, cx, s.groundY + 2, cz);
  for (let dir = 0; dir < 4; dir += 1) {
    const [nx, nz] = [cx + CARDINAL_DX[dir]!, cz + CARDINAL_DZ[dir]!];
    if (nx >= 0 && nx < w && nz >= 0 && nz < d) approachGroundCol(s, nx, nz, stepUp);
  }
};

const seedPerimeterAndSockets = (s: GroundApproachState): void => {
  const [w, _h, d] = s.grid.size;
  for (let x = 0; x < w; x += 1) {
    approachGroundCol(s, x, 0, true);
    if (d > 1) approachGroundCol(s, x, d - 1, true);
  }
  for (let z = 1; z < d - 1; z += 1) {
    approachGroundCol(s, 0, z, true);
    if (w > 1) approachGroundCol(s, w - 1, z, true);
  }
  for (const socket of s.grid.sockets) {
    if (socket.schema !== 'std.entry') continue;
    const p = socket.position;
    const [sx, sy, sz] = [Math.round(p[0]), Math.round(p[1]), Math.round(p[2])];
    if ([sx, sy, sz].every(Number.isFinite) && canStandAt(s.grid, s.paletteMeta, sx, sy, sz))
      enqueueNeighbor(sx, sy, sz, w, d, s.visited, s.queue);
  }
};

const runCirculationBfs = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  visited: Uint8Array,
): void => {
  const [w, _h, d] = grid.size;
  const state: GroundApproachState = {
    grid,
    paletteMeta,
    interiorMask,
    groundY: Math.max(0, -(grid.originY ?? 0)),
    groundSeen: new Uint8Array(w * d),
    groundQueue: [],
    visited,
    queue: [],
  };
  seedPerimeterAndSockets(state);
  let groundHead = 0;
  let queueHead = 0;
  while (groundHead < state.groundQueue.length || queueHead < state.queue.length) {
    while (groundHead < state.groundQueue.length) {
      expandGroundCol(state, state.groundQueue[groundHead]!);
      groundHead += 1;
    }
    while (queueHead < state.queue.length) {
      expandCapsuleNeighbors(state, state.queue[queueHead]!);
      queueHead += 1;
    }
  }
};

const computeHeadroom = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): number => {
  const h = grid.size[1];
  let clear = 0;
  for (let ry = y; ry < h; ry += 1) {
    if (!isPassableAt(grid, paletteMeta, x, ry, z)) break;
    clear += 1;
  }
  return clear;
};

const floorSpan = (base: number, top: number): string => `${base}:${top}`;

/** Interior circulation applies to enclosed rooms, not open spaces such as courtyards. */
const requiredSpaces = (grid: StructureGrid): Pick<StructureGrid, 'rooms' | 'floors'> => {
  const rooms: StructureGrid['rooms'][number][] = [];
  const floorApplicability = new Map<string, boolean>();
  for (const room of grid.rooms) {
    const required = isEnclosedRoom(room);
    if (required) rooms.push(room);
    const span = floorSpan(room.from[1], room.to[1]);
    floorApplicability.set(span, required || floorApplicability.get(span) === true);
  }
  // A floor is exempt only if its declared room span contains exclusively exempt rooms.
  // Roomless floors are still required; absence of stand cells never determines applicability.
  const floors = grid.floors.filter(
    (f) => floorApplicability.get(floorSpan(f.y, f.y + f.height)) !== false,
  );
  return { rooms, floors };
};

const isRoomReachable = (
  grid: StructureGrid,
  walkableMask: Uint8Array,
  visited: Uint8Array,
  room: StructureGrid['rooms'][number],
): boolean => {
  const [w, h, d] = grid.size;
  for (let y = Math.max(1, room.from[1] + 1); y <= Math.min(h - 2, room.to[1] - 1); y += 1) {
    for (let z = Math.max(0, room.from[2]); z <= Math.min(d - 1, room.to[2]); z += 1) {
      for (let x = Math.max(0, room.from[0]); x <= Math.min(w - 1, room.to[0]); x += 1) {
        const idx = (y * d + z) * w + x;
        if (walkableMask[idx] !== 1 || classifyRoomCell(room, x, y, z) !== 'interior') continue;
        if (visited[idx] === 1) return true;
      }
    }
  }
  return false;
};

const isFloorReachable = (
  grid: StructureGrid,
  walkableMask: Uint8Array,
  visited: Uint8Array,
  floor: StructureGrid['floors'][number],
): boolean => {
  const [w, h, d] = grid.size;
  const minY = Math.max(1, floor.y + 1);
  const maxY = Math.min(h - 2, floor.y + floor.height - 1);
  for (let y = minY; y <= maxY; y += 1) {
    for (let i = y * w * d; i < (y + 1) * w * d; i += 1) {
      if (walkableMask[i] === 1 && visited[i] === 1) return true;
    }
  }
  return false;
};

const isConnectorBlock = (meta: PaletteStateMeta | undefined): boolean =>
  meta !== undefined && (meta.isStair || meta.isLadder);

const hasFloorSlabAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, _h, d] = grid.size;
  if (x < 0 || x >= w || z < 0 || z >= d) return false;
  const st = grid.voxels[(y * d + z) * w + x]!;
  return st > 0 && paletteMeta[st]!.canStandOn;
};

const isNarrowCeilingBeam = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  if (y <= 1) return false;
  const [w, _h, d] = grid.size;
  const st = grid.voxels[(y * d + z) * w + x]!;
  const below = grid.voxels[((y - 1) * d + z) * w + x]!;
  if (isConnectorBlock(paletteMeta[st]) || isConnectorBlock(paletteMeta[below])) return false;
  if (grid.floors.length > 0) return !grid.floors.some((f) => y === f.y + 1);
  const hasX =
    hasFloorSlabAt(grid, paletteMeta, x - 1, y - 1, z) ||
    hasFloorSlabAt(grid, paletteMeta, x + 1, y - 1, z);
  const hasZ =
    hasFloorSlabAt(grid, paletteMeta, x, y - 1, z - 1) ||
    hasFloorSlabAt(grid, paletteMeta, x, y - 1, z + 1);
  return !(hasX && hasZ);
};

const scanRowWalkable = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  walkableMask: Uint8Array,
  y: number,
  z: number,
): { readonly walkable: number; readonly headroom: number; readonly connectors: number } => {
  const [w, _h, d] = grid.size;
  let walkable = 0;
  let headroom = 0;
  let connectors = 0;
  for (let x = 0; x < w; x += 1) {
    const idx = (y * d + z) * w + x;
    const st = grid.voxels[idx]!;
    if (st > 0 && isConnectorBlock(paletteMeta[st])) connectors += 1;
    if (interiorMask[idx] !== 1 || !canStandAt(grid, paletteMeta, x, y, z)) continue;
    if (isNarrowCeilingBeam(grid, paletteMeta, x, y, z)) continue;
    walkableMask[idx] = 1;
    walkable += 1;
    headroom += computeHeadroom(grid, paletteMeta, x, y, z);
  }
  return { walkable, headroom, connectors };
};

const scanWalkableAndConnectors = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
  walkableMask: Uint8Array,
): {
  readonly walkableCells: number;
  readonly headroomSum: number;
  readonly verticalConnectors: number;
} => {
  const [_w, h, d] = grid.size;
  let walkableCells = 0;
  let headroomSum = 0;
  let verticalConnectors = 0;
  for (let y = 1; y < h - 1; y += 1) {
    for (let z = 0; z < d; z += 1) {
      const row = scanRowWalkable(grid, paletteMeta, interiorMask, walkableMask, y, z);
      walkableCells += row.walkable;
      headroomSum += row.headroom;
      verticalConnectors += row.connectors;
    }
  }
  return { walkableCells, headroomSum, verticalConnectors };
};

const tallyReachedAndDoors = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  walkableMask: Uint8Array,
  visited: Uint8Array,
): { readonly reachableCells: number; readonly reachedDoors: number } => {
  const [w, _h, d] = grid.size;
  let reachableCells = 0;
  const doors = new Set<string>();
  for (let idx = 0; idx < walkableMask.length; idx += 1) {
    if (visited[idx] !== 1) continue;
    if (walkableMask[idx] === 1) reachableCells += 1;
    const st = grid.voxels[idx]!;
    if (st > 0 && paletteMeta[st]!.isDoor) doors.add(`${idx % w},${Math.floor(idx / w) % d}`);
  }
  return { reachableCells, reachedDoors: doors.size };
};

/** Runs 1x2x1 player capsule 3D BFS through floors, doors, stairs, and ladders. */
export const analyzeCirculation = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: Uint8Array,
): CirculationResult => {
  const walkableMask = new Uint8Array(grid.voxels.length);
  const visited = new Uint8Array(grid.voxels.length);
  const scan = scanWalkableAndConnectors(grid, paletteMeta, interiorMask, walkableMask);

  runCirculationBfs(grid, paletteMeta, interiorMask, visited);

  const reached = tallyReachedAndDoors(grid, paletteMeta, walkableMask, visited);
  const required = requiredSpaces(grid);
  const unreachableRooms = required.rooms
    .filter((r) => !isRoomReachable(grid, walkableMask, visited, r))
    .map((r) => r.name);
  const unreachableFloors = required.floors
    .filter((f) => !isFloorReachable(grid, walkableMask, visited, f))
    .map((f) => f.name);
  const declaredDoors = grid.openings.filter((o) => o.kind === 'door').length;
  const [w, h, d] = grid.size;
  const stairGates = evaluateGridStairGates(
    grid,
    (x, y, z) => canStandAt(grid, paletteMeta, x, y, z),
    (x, y, z) =>
      x >= 0 && x < w && y >= 0 && y < h && z >= 0 && z < d && visited[(y * d + z) * w + x] === 1,
  );
  return {
    walkableCells: scan.walkableCells,
    reachableCells: reached.reachableCells,
    walkableReachRatio:
      scan.walkableCells > 0 ? round4(reached.reachableCells / scan.walkableCells) : 0,
    avgInteriorHeadroom: scan.walkableCells > 0 ? round2(scan.headroomSum / scan.walkableCells) : 0,
    accessibleDoorways: Math.max(reached.reachedDoors, declaredDoors),
    unreachableRooms,
    unreachableFloors,
    verticalConnectors: scan.verticalConnectors,
    ...stairGates,
  };
};
