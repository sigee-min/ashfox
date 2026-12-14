import type { StructureGrid } from '../../compiler/structure/contract';
import {
  isStandCell,
  MAX_STEP_HEIGHT,
  physicsStates,
  stepRise,
} from '../../compiler/structure/meta/blockPhysics';
import { type PhysicsState } from '../../compiler/structure/meta/collisionBoxes';
import {
  classifyFootprintCell,
  classifyRoomCell,
  isEnclosedRoom,
} from '../../compiler/structure/ops/octagon';
import type { BlockDescriptor } from '../../compiler/structure/tiles/blocks';
import type { PaletteStateMeta } from './paletteMeta';

const CARDINAL_DX = [1, -1, 0, 0] as const;
const CARDINAL_DZ = [0, 0, 1, -1] as const;

export const isPassableAt = (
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

export const canStandAt = (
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

export const runCirculationBfs = (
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
