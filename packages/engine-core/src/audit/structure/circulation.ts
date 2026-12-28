import {
  brickField,
  cellIndices,
  readCell,
  writeCell,
  type BrickField,
} from '../../compiler/structure/bricks';

import { round2, round4 } from '@ashfox/internal-contracts';
import type { StructureGrid } from '../../compiler/structure/contract';
import { DIRS4 as DIRS_4 } from '../../compiler/structure/spatial';
import {
  isStandCell,
  MAX_STEP_HEIGHT,
  physicsStates,
  stepRise,
} from '../../compiler/structure/meta/physics';
import type { PhysicsState } from '../../compiler/structure/meta/physics';
import {
  classifyFootprintCell,
  classifyRoomCell,
  isEnclosedRoom,
} from '../../compiler/structure/spatial';
import type { BlockDescriptor } from '../../compiler/structure/tiles';
import { stateParts } from '../../project/structure/block';
import type { PaletteStateMeta } from './paletteMeta';

export interface CirculationResult {
  readonly walkableCells: number;
  readonly reachableCells: number;
  readonly walkableReachRatio: number;
  readonly avgInteriorHeadroom: number;
  readonly accessibleDoorways: number;
  readonly accessibleDoorwayIds: readonly string[];
  readonly declaredDoorways: number;
  readonly unreachableEntries: readonly string[];
  readonly unreachableRooms: readonly string[];
  readonly unreachableFloors: readonly string[];
  readonly verticalConnectors: number;
  readonly stairEntryBlocked: readonly string[];
  readonly stairExitBlocked: readonly string[];
  readonly doorToStairDisconnected: readonly string[];
}

interface GridBfsState {
  readonly grid: StructureGrid;
  readonly paletteMeta: readonly PaletteStateMeta[];
  readonly descs: readonly BlockDescriptor[];
  readonly states: readonly PhysicsState[];
  readonly interiorMask: BrickField;
  readonly navigation?: BrickField;
  readonly groundY: number;
  readonly groundSeen: Uint8Array;
  readonly groundQueue: number[];
  readonly visited: BrickField;
  readonly queue: number[];
}

const voxelIdx = (grid: StructureGrid, x: number, y: number, z: number): number =>
  (y * grid.size[2] + z) * grid.size[0] + x;

const isPassableAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return false;
  const st = readCell(grid.voxels, voxelIdx(grid, x, y, z));
  return st <= 0 || paletteMeta[st]!.isPassable;
};

const isConnectorBlock = (meta: PaletteStateMeta | undefined): boolean =>
  meta !== undefined && (meta.isStair || meta.isLadder);

const enqueueCell = (s: GridBfsState, x: number, y: number, z: number): void => {
  const next = voxelIdx(s.grid, x, y, z);
  if (readCell(s.visited, next) !== 0 || (s.navigation && !readCell(s.navigation, next))) return;
  writeCell(s.visited, next, 1);
  s.queue.push(next);
};

const isInsideEnclosedEnvelope = (grid: StructureGrid, x: number, y: number, z: number): boolean =>
  grid.rooms.some(
    (r) =>
      isEnclosedRoom(r) &&
      classifyRoomCell(r, x, y, z) !== 'outside' &&
      classifyFootprintCell(x, z, r.from, r.to, r.shape) === 'interior',
  );

const isDoorAt = (s: GridBfsState, x: number, y: number, z: number): boolean => {
  const st = readCell(s.grid.voxels, voxelIdx(s.grid, x, y, z));
  return st > 0 && s.paletteMeta[st]!.isDoor;
};

const isExteriorCell = (s: GridBfsState, x: number, y: number, z: number): boolean =>
  readCell(s.interiorMask, voxelIdx(s.grid, x, y, z)) === 0 &&
  !isInsideEnclosedEnvelope(s.grid, x, y, z);

const isOpenGround = (s: GridBfsState, x: number, z: number): boolean => {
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

const pushGroundCol = (s: GridBfsState, x: number, z: number): void => {
  const col = z * s.grid.size[0] + x;
  if (s.groundSeen[col] !== 0) return;
  s.groundSeen[col] = 1;
  s.groundQueue.push(col);
};

const seedGroundCell = (s: GridBfsState, x: number, y: number, z: number): void => {
  if (s.navigation && s.queue.length) return;
  if (!isStandCell(s.grid, s.descs, x, y, z)) return;
  if (isExteriorCell(s, x, y, z) || isDoorAt(s, x, y, z)) enqueueCell(s, x, y, z);
};

const approachGroundCol = (s: GridBfsState, x: number, z: number, stepUp: boolean): void => {
  if (isOpenGround(s, x, z)) pushGroundCol(s, x, z);
  if (s.groundY >= 1) seedGroundCell(s, x, s.groundY, z);
  if (stepUp) seedGroundCell(s, x, s.groundY + 1, z);
};

const isStepUpAllowed = (
  s: GridBfsState,
  cx: number,
  cy: number,
  cz: number,
  nx: number,
  nz: number,
): boolean => {
  if (!isPassableAt(s.grid, s.paletteMeta, cx, cy + 2, cz)) return false;
  const st = readCell(s.grid.voxels, voxelIdx(s.grid, nx, cy, nz));
  if (st <= 0) return false;
  if (
    s.paletteMeta[st]!.isLadder ||
    (!s.navigation && readCell(s.interiorMask, voxelIdx(s.grid, cx, cy, cz)) === 0)
  )
    return true;
  return stepRise(s.grid, s.descs, s.states, [cx, cy, cz], nx, nz, 1) <= MAX_STEP_HEIGHT;
};

const checkGroundReturn = (
  s: GridBfsState,
  cx: number,
  cy: number,
  cz: number,
  isLadder: boolean,
): void => {
  if (cy !== s.groundY && cy !== s.groundY + 1) return;
  const isDrop = cy === s.groundY + 1;
  if (isDrop && isLadder && isOpenGround(s, cx, cz)) pushGroundCol(s, cx, cz);
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [cx + dx, cz + dz];
    if (isDrop && !isPassableAt(s.grid, s.paletteMeta, nx, cy + 1, nz)) continue;
    if (isOpenGround(s, nx, nz)) pushGroundCol(s, nx, nz);
  }
};

const tryCardinalStep = (
  s: GridBfsState,
  cx: number,
  cy: number,
  cz: number,
  nx: number,
  nz: number,
): void => {
  if (isStandCell(s.grid, s.descs, nx, cy, nz)) {
    enqueueCell(s, nx, cy, nz);
  } else if (
    isStandCell(s.grid, s.descs, nx, cy + 1, nz) &&
    isStepUpAllowed(s, cx, cy, cz, nx, nz)
  ) {
    enqueueCell(s, nx, cy + 1, nz);
  } else if (
    isPassableAt(s.grid, s.paletteMeta, nx, cy + 1, nz) &&
    isStandCell(s.grid, s.descs, nx, cy - 1, nz) &&
    (!s.navigation || isStepUpAllowed(s, nx, cy - 1, nz, cx, cz))
  ) {
    enqueueCell(s, nx, cy - 1, nz);
  }
};

const expandCapsuleNeighbors = (s: GridBfsState, cur: number): void => {
  const [w, , d] = s.grid.size;
  const cx = cur % w;
  const cz = ((cur / w) | 0) % d;
  const cy = (cur / (w * d)) | 0;
  const curSt = readCell(s.grid.voxels, cur);
  const isLadder = curSt > 0 && s.paletteMeta[curSt]!.isLadder;
  if (isLadder) {
    if (isStandCell(s.grid, s.descs, cx, cy + 1, cz)) enqueueCell(s, cx, cy + 1, cz);
    if (isStandCell(s.grid, s.descs, cx, cy - 1, cz)) enqueueCell(s, cx, cy - 1, cz);
  }
  for (const [dx, dz] of DIRS_4) tryCardinalStep(s, cx, cy, cz, cx + dx, cz + dz);
  if (!s.navigation) checkGroundReturn(s, cx, cy, cz, isLadder);
};

const seedPerimeterAndSockets = (s: GridBfsState): void => {
  const [w, , d] = s.grid.size;
  for (let x = 0; x < w; x += 1) {
    approachGroundCol(s, x, 0, true);
    if (d > 1) approachGroundCol(s, x, d - 1, true);
  }
  for (let z = 1; z < d - 1; z += 1) {
    approachGroundCol(s, 0, z, true);
    if (w > 1) approachGroundCol(s, w - 1, z, true);
  }
  if (s.navigation) return;
  for (const socket of s.grid.sockets) {
    if (socket.schema !== 'std.entry') continue;
    const [sx, sy, sz] = socket.position.map(Math.round) as [number, number, number];
    if ([sx, sy, sz].every(Number.isFinite) && isStandCell(s.grid, s.descs, sx, sy, sz))
      enqueueCell(s, sx, sy, sz);
  }
};

const expandGroundCol = (s: GridBfsState, col: number): void => {
  const [w, , d] = s.grid.size;
  const [cx, cz] = [col % w, (col / w) | 0];
  const stepUp = isPassableAt(s.grid, s.paletteMeta, cx, s.groundY + 2, cz);
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [cx + dx, cz + dz];
    if (nx >= 0 && nx < w && nz >= 0 && nz < d) approachGroundCol(s, nx, nz, stepUp);
  }
};

const runCirculationBfs = (s: GridBfsState): void => {
  seedPerimeterAndSockets(s);
  let groundHead = 0;
  let queueHead = 0;
  while (groundHead < s.groundQueue.length || queueHead < s.queue.length) {
    while (groundHead < s.groundQueue.length) expandGroundCol(s, s.groundQueue[groundHead++]!);
    while (queueHead < s.queue.length) expandCapsuleNeighbors(s, s.queue[queueHead++]!);
  }
};

const isNarrowCeilingBeam = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): boolean => {
  if (y <= 1) return false;
  const st = readCell(grid.voxels, voxelIdx(grid, x, y, z));
  const below = readCell(grid.voxels, voxelIdx(grid, x, y - 1, z));
  if (isConnectorBlock(paletteMeta[st]) || isConnectorBlock(paletteMeta[below])) return false;
  if (grid.floors.length > 0) return !grid.floors.some((f) => y === f.y + 1);
  const [w, , d] = grid.size;
  const slab = (sx: number, sz: number) => {
    if (sx < 0 || sx >= w || sz < 0 || sz >= d) return false;
    const v = readCell(grid.voxels, voxelIdx(grid, sx, y - 1, sz));
    return v > 0 && paletteMeta[v]!.canStandOn;
  };
  return !((slab(x - 1, z) || slab(x + 1, z)) && (slab(x, z - 1) || slab(x, z + 1)));
};

const isRoomReachable = (
  grid: StructureGrid,
  walkableMask: BrickField,
  visited: BrickField,
  room: StructureGrid['rooms'][number],
): boolean => {
  const [w, h, d] = grid.size;
  for (let y = Math.max(1, room.from[1] + 1); y <= Math.min(h - 2, room.to[1] - 1); y += 1) {
    for (let z = Math.max(0, room.from[2]); z <= Math.min(d - 1, room.to[2]); z += 1) {
      for (let x = Math.max(0, room.from[0]); x <= Math.min(w - 1, room.to[0]); x += 1) {
        const idx = voxelIdx(grid, x, y, z);
        if (
          readCell(walkableMask, idx) === 1 &&
          readCell(visited, idx) === 1 &&
          classifyRoomCell(room, x, y, z) === 'interior'
        )
          return true;
      }
    }
  }
  return false;
};

const isFloorReachable = (
  grid: StructureGrid,
  walkableMask: BrickField,
  visited: BrickField,
  floor: StructureGrid['floors'][number],
): boolean => {
  const [w, h, d] = grid.size;
  for (let y = Math.max(1, floor.y + 1); y <= Math.min(h - 2, floor.y + floor.height - 1); y += 1) {
    for (let i = y * w * d; i < (y + 1) * w * d; i += 1) {
      if (readCell(walkableMask, i) === 1 && readCell(visited, i) === 1) return true;
    }
  }
  return false;
};

const collectInteriorGateFailures = (grid: StructureGrid, gateId: string): string[] => {
  const out: string[] = [];
  for (const r of grid.interiors ?? []) {
    const g = r.audit.hard_gates.find((h) => h.id === gateId);
    if (g && !g.passed) out.push(...(g.targets ?? [r.room_id]).map((t) => `${r.room_id}:${t}`));
  }
  return out;
};

const checkApproachCells = (
  stairId: string,
  cells: readonly (readonly [number, number, number])[],
  rooms: readonly StructureGrid['rooms'][number][] | null,
  canStand: (x: number, y: number, z: number) => boolean,
  isVisited: (x: number, y: number, z: number) => boolean,
  hasEntryPortal: boolean,
  blocked: Set<string>,
  disconnected: Set<string>,
): void => {
  for (const [x, y, z] of cells) {
    const outRoom =
      rooms !== null && !rooms.some((r) => classifyRoomCell(r, x, y, z) === 'interior');
    if (outRoom || !canStand(x, y, z)) blocked.add(`${stairId}@(${x},${y},${z})`);
    if (hasEntryPortal && !isVisited(x, y, z)) disconnected.add(stairId);
  }
};

/** Evaluates 3D voxel + interior-level stair entry/exit and door-to-stair connectivity gates. */
const evaluateGridStairGates = (
  grid: StructureGrid,
  canStand: (x: number, y: number, z: number) => boolean,
  isVisited: (x: number, y: number, z: number) => boolean,
): {
  readonly stairEntryBlocked: readonly string[];
  readonly stairExitBlocked: readonly string[];
  readonly doorToStairDisconnected: readonly string[];
} => {
  const entryBlocked = new Set<string>(collectInteriorGateFailures(grid, 'stair_entry_blocked'));
  const exitBlocked = new Set<string>(collectInteriorGateFailures(grid, 'stair_exit_blocked'));
  const disconnected = new Set<string>(
    collectInteriorGateFailures(grid, 'door_to_stair_disconnected'),
  );
  const hasEntryPortal =
    grid.openings.some((o) => o.kind === 'door' || o.kind === 'arch') ||
    grid.sockets.some((s) => s.schema === 'std.entry');
  for (const st of grid.stairs ?? []) {
    const inRoom = st.inRoom ? grid.rooms.find((r) => r.name === st.inRoom) : undefined;
    const upperRooms = grid.rooms.filter(
      (r) => isEnclosedRoom(r) && r.from[1] <= st.yTo && r.to[1] > st.yTo,
    );
    checkApproachCells(
      st.id,
      st.entryCells,
      inRoom ? [inRoom] : null,
      canStand,
      isVisited,
      hasEntryPortal,
      entryBlocked,
      disconnected,
    );
    checkApproachCells(
      st.id,
      st.exitCells,
      upperRooms.length > 0 ? upperRooms : null,
      canStand,
      isVisited,
      hasEntryPortal,
      exitBlocked,
      disconnected,
    );
  }
  return {
    stairEntryBlocked: [...entryBlocked],
    stairExitBlocked: [...exitBlocked],
    doorToStairDisconnected: [...disconnected],
  };
};

const computeHeadroom = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): number => {
  let clear = 0;
  for (let ry = y; ry < grid.size[1] && isPassableAt(grid, paletteMeta, x, ry, z); ry += 1)
    clear += 1;
  return clear;
};

const isWalkableInteriorCell = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  descs: readonly BlockDescriptor[],
  interiorMask: BrickField,
  x: number,
  y: number,
  z: number,
  idx: number,
): boolean =>
  readCell(interiorMask, idx) === 1 &&
  isStandCell(grid, descs, x, y, z) &&
  !isNarrowCeilingBeam(grid, paletteMeta, x, y, z);

const scanWalkableStats = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  descs: readonly BlockDescriptor[],
  interiorMask: BrickField,
  walkableMask: BrickField,
  navigation?: BrickField,
) => {
  const [w, h, d] = grid.size;
  let walkableCells = 0;
  let headroomSum = 0;
  let verticalConnectors = 0;
  for (const idx of cellIndices(grid.voxels, 1)) {
    const y = Math.floor(idx / (w * d));
    if (y > 0 && y < h - 1 && isConnectorBlock(paletteMeta[readCell(grid.voxels, idx)]))
      verticalConnectors++;
  }
  for (const idx of cellIndices(navigation ?? interiorMask, 1)) {
    const x = idx % w,
      y = Math.floor(idx / (w * d)),
      z = Math.floor(idx / w) % d;
    if (
      !navigation &&
      !isWalkableInteriorCell(grid, paletteMeta, descs, interiorMask, x, y, z, idx)
    )
      continue;
    if (!navigation) writeCell(walkableMask, idx, 1);
    walkableCells++;
    headroomSum += computeHeadroom(grid, paletteMeta, x, y, z);
  }
  return { walkableCells, headroomSum, verticalConnectors };
};

const isLowerDoorPortal = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  lowerDoorMask: Uint8Array,
  idx: number,
  layerSize: number,
): boolean => {
  const st = readCell(grid.voxels, idx);
  if (st <= 0 || lowerDoorMask[st] !== 1) return false;
  if (idx < layerSize) return true;
  const below = readCell(grid.voxels, idx - layerSize);
  return !(below > 0 && paletteMeta[below]!.isDoor);
};

const tallyReachedAndDoors = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  walkableMask: BrickField,
  visited: BrickField,
) => {
  const [w, , d] = grid.size;
  const layerSize = w * d;
  const originY = grid.originY ?? 0;
  const lowerDoorMask = new Uint8Array(grid.states.length);
  for (let i = 1; i < grid.states.length; i += 1) {
    if (paletteMeta[i]!.isDoor && stateParts(grid.states[i]!).properties.half !== 'upper')
      lowerDoorMask[i] = 1;
  }
  let reachableCells = 0;
  const accessibleDoorwayIds: string[] = [];
  for (const idx of cellIndices(visited, 1)) {
    if (readCell(visited, idx) !== 1) continue;
    if (readCell(walkableMask, idx) === 1) reachableCells += 1;
    if (isLowerDoorPortal(grid, paletteMeta, lowerDoorMask, idx, layerSize)) {
      accessibleDoorwayIds.push(
        `door(${idx % w},${Math.floor(idx / layerSize) + originY},${Math.floor(idx / w) % d})`,
      );
    }
  }
  return { reachableCells, accessibleDoorwayIds };
};

const requiredSpaces = (grid: StructureGrid) => {
  const rooms: StructureGrid['rooms'][number][] = [];
  const floorApplicability = new Map<string, boolean>();
  for (const room of grid.rooms) {
    const required = isEnclosedRoom(room);
    if (required) rooms.push(room);
    const span = `${room.from[1]}:${room.to[1]}`;
    floorApplicability.set(span, required || floorApplicability.get(span) === true);
  }
  const floors = grid.floors.filter(
    (f) => floorApplicability.get(`${f.y}:${f.y + f.height}`) !== false,
  );
  return { rooms, floors };
};

const missingEntries = (
  grid: StructureGrid,
  visited: (x: number, y: number, z: number) => boolean,
) => {
  const missing = grid.sockets
    .filter((s) => s.schema === 'std.entry' && !visited(...s.position))
    .map((s) => s.id);
  for (const { kind, room, wall, from, to } of grid.openings) {
    if (kind !== 'door' && kind !== 'arch' && kind !== 'arcade') continue;
    let reached = false;
    for (let x = from[0]; x <= to[0]; x++)
      for (let z = from[2]; z <= to[2]; z++) if (visited(x, from[1], z)) reached = true;
    if (!reached) missing.push(room + '.' + wall);
  }
  return missing;
};

/** Runs 1x2x1 player capsule 3D BFS through floors, doors, stairs, and ladders. */
export const analyzeCirculation = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  interiorMask: BrickField,
  navigation?: BrickField,
): CirculationResult => {
  const [w, h, d] = grid.size;
  const descs = paletteMeta.map((m) => m.descriptor);
  const walkableMask = navigation ?? brickField(grid.size);
  const visited = brickField(grid.size);
  const scan = scanWalkableStats(grid, paletteMeta, descs, interiorMask, walkableMask, navigation);
  runCirculationBfs({
    grid,
    paletteMeta,
    descs,
    states: physicsStates(grid.states),
    interiorMask,
    navigation,
    groundY: Math.max(0, -(grid.originY ?? 0)),
    groundSeen: new Uint8Array(w * d),
    groundQueue: [],
    visited,
    queue: [],
  });
  const reached = tallyReachedAndDoors(grid, paletteMeta, walkableMask, visited);
  const required = requiredSpaces(grid);
  const isVisited = (x: number, y: number, z: number) =>
    x >= 0 &&
    x < w &&
    y >= 0 &&
    y < h &&
    z >= 0 &&
    z < d &&
    readCell(visited, voxelIdx(grid, x, y, z)) === 1;
  const stairGates = evaluateGridStairGates(
    grid,
    (x, y, z) => isStandCell(grid, descs, x, y, z),
    isVisited,
  );
  return {
    walkableCells: scan.walkableCells,
    reachableCells: reached.reachableCells,
    walkableReachRatio:
      scan.walkableCells > 0 ? round4(reached.reachableCells / scan.walkableCells) : 0,
    avgInteriorHeadroom: scan.walkableCells > 0 ? round2(scan.headroomSum / scan.walkableCells) : 0,
    accessibleDoorways: reached.accessibleDoorwayIds.length,
    accessibleDoorwayIds: reached.accessibleDoorwayIds,
    declaredDoorways: grid.openings.filter((o) => o.kind === 'door').length,
    unreachableEntries: navigation ? missingEntries(grid, isVisited) : [],
    unreachableRooms: required.rooms
      .filter((r) => !isRoomReachable(grid, walkableMask, visited, r))
      .map((r) => r.name),
    unreachableFloors: required.floors
      .filter((f) => !isFloorReachable(grid, walkableMask, visited, f))
      .map((f) => f.name),
    verticalConnectors: scan.verticalConnectors,
    ...stairGates,
  };
};
