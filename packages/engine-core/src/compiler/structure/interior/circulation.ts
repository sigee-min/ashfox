import { MinHeap } from '../../../math/minHeap';
import type { CardinalFacing, IntVec2, IntVec3 } from '../../../project/structure/contract';
import { packCellKey } from '../tiles/voxelKey';
import type {
  InteriorAuditGate,
  InteriorOpeningSpan,
  InteriorRoomInput,
  InteriorStairSpan,
  InteriorSubVoxelIR,
  PartitionVolumeSpec,
} from './contract';
import {
  buildWalkGrid,
  collectStairShaftSet,
  isCellPassable,
  runCirculationBfs,
} from './solverPath';
import {
  DIRS_4,
  addOccupied,
  isCellBlockedAt,
  openingInwardCell,
  resolvePartitionDoorway,
  resolvePartitionSpan,
  resolvePlatformRect,
  type OccupiedMap,
} from './zoneRect';

export interface CirculationSpine {
  readonly spineCells: ReadonlySet<number>;
  readonly doorwayClearCells: ReadonlySet<number>;
  readonly stairEntryCells: ReadonlySet<number>;
  readonly stairExitCells: ReadonlySet<number>;
  readonly stairShaftCells: ReadonlySet<number>;
  readonly stairHeadroomCells: ReadonlySet<number>;
  readonly wallSkipCells: ReadonlySet<number>;
  readonly corridorCells: ReadonlySet<number>;
  readonly lockedMap: OccupiedMap;
}

interface SpineBounds {
  readonly ix0: number;
  readonly ix1: number;
  readonly iz0: number;
  readonly iz1: number;
  readonly floorY: number;
  readonly floorSlabY: number;
  readonly ceilY: number;
}

const WALL_INWARD: Readonly<Record<CardinalFacing, IntVec2>> = {
  north: [0, 1],
  south: [0, -1],
  west: [1, 0],
  east: [-1, 0],
};

const roomSpineBounds = (room: InteriorRoomInput): SpineBounds => ({
  ix0: room.bounds_from[0] + 1,
  ix1: room.bounds_to[0] - 1,
  iz0: room.bounds_from[2] + 1,
  iz1: room.bounds_to[2] - 1,
  floorY: room.bounds_from[1] + 1,
  floorSlabY: room.bounds_from[1],
  ceilY: room.bounds_to[1],
});

const inBounds = (b: SpineBounds, x: number, z: number): boolean =>
  x >= b.ix0 && x <= b.ix1 && z >= b.iz0 && z <= b.iz1;

const addOpeningClear = (op: InteriorOpeningSpan, b: SpineBounds, out: Set<number>): void => {
  if (op.kind === 'window' || op.kind === 'bay_window' || op.from[1] > b.floorY + 1) return;
  const [dx, dz] = WALL_INWARD[op.wall];
  for (let z = op.from[2]; z <= op.to[2]; z += 1) {
    for (let x = op.from[0]; x <= op.to[0]; x += 1) {
      for (const dist of [1, 2]) {
        if (inBounds(b, x + dx * dist, z + dz * dist))
          out.add(packCellKey(x + dx * dist, z + dz * dist));
      }
    }
  }
};

const addPartitionDoorClear = (
  room: InteriorRoomInput,
  vol: PartitionVolumeSpec,
  b: SpineBounds,
  out: Set<number>,
): void => {
  const span = resolvePartitionSpan(room, vol);
  if (!span) return;
  const { doorAt, doorW } = resolvePartitionDoorway(vol);
  const lo = Math.max(span[0], doorAt);
  const hi = Math.min(span[1] + 1, doorAt + doorW);
  for (let u = lo; u < hi; u += 1) {
    for (const off of [-1, 0, 1]) {
      const x = vol.axis === 'x' ? u : vol.at_pos + off;
      const z = vol.axis === 'z' ? u : vol.at_pos + off;
      if (inBounds(b, x, z)) out.add(packCellKey(x, z));
    }
  }
};

const collectDoorwayClearSet = (room: InteriorRoomInput, b: SpineBounds): ReadonlySet<number> => {
  const out = new Set<number>();
  for (const op of room.openings) addOpeningClear(op, b, out);
  for (const vol of room.volumes) {
    if (vol.kind === 'partition') addPartitionDoorClear(room, vol, b, out);
  }
  return out;
};

const isStepHeadroomInRoom = (b: SpineBounds, sy: number): boolean =>
  (sy >= b.floorSlabY && sy <= b.ceilY) || (sy <= b.floorSlabY && sy + 3 >= b.floorSlabY);

const addFloorApproachCells = (
  cells: readonly IntVec3[],
  b: SpineBounds,
  out: Set<number>,
): void => {
  for (const [x, y, z] of cells) {
    if (y === b.floorY && inBounds(b, x, z)) out.add(packCellKey(x, z));
  }
};

const addSingleStairMasks = (
  st: InteriorStairSpan,
  b: SpineBounds,
  stairHeadroomCells: Set<number>,
  stairEntryCells: Set<number>,
  stairExitCells: Set<number>,
): void => {
  for (const [sx, sy, sz] of st.step_cells) {
    if (inBounds(b, sx, sz) && isStepHeadroomInRoom(b, sy))
      stairHeadroomCells.add(packCellKey(sx, sz));
  }
  addFloorApproachCells(st.entry_cells, b, stairEntryCells);
  addFloorApproachCells(st.exit_cells, b, stairExitCells);
};

const collectStairMasks = (room: InteriorRoomInput, b: SpineBounds) => {
  const stairShaftCells = new Set<number>(collectStairShaftSet(room));
  const stairHeadroomCells = new Set<number>();
  const stairEntryCells = new Set<number>();
  const stairExitCells = new Set<number>();
  for (const vol of room.volumes) {
    if (vol.kind === 'mezzanine' && vol.stair_at && inBounds(b, vol.stair_at[0], vol.stair_at[1])) {
      stairShaftCells.add(packCellKey(vol.stair_at[0], vol.stair_at[1]));
    }
  }
  for (const st of room.stairs ?? []) {
    addSingleStairMasks(st, b, stairHeadroomCells, stairEntryCells, stairExitCells);
  }
  return { stairEntryCells, stairExitCells, stairShaftCells, stairHeadroomCells };
};

const collectPlatformCells = (room: InteriorRoomInput): ReadonlySet<number> => {
  const out = new Set<number>();
  for (const vol of room.volumes) {
    if (vol.kind !== 'platform') continue;
    const r = resolvePlatformRect(room, vol);
    for (let z = r.oz; z < r.oz + r.d; z += 1) {
      for (let x = r.ox; x < r.ox + r.w; x += 1) out.add(packCellKey(x, z));
    }
  }
  return out;
};

const isSpinePassable = (
  b: SpineBounds,
  x: number,
  z: number,
  shaft: ReadonlySet<number>,
  structuralOccupied: OccupiedMap,
): boolean => {
  if (!inBounds(b, x, z)) return false;
  const k = packCellKey(x, z);
  return (
    !shaft.has(k) && !isCellBlockedAt(structuralOccupied, k, { y0: b.floorY, y1: b.floorY + 1.8 })
  );
};

const nearestPassable = (
  b: SpineBounds,
  tx: number,
  tz: number,
  shaft: ReadonlySet<number>,
  structuralOccupied: OccupiedMap,
): IntVec2 | null => {
  let best: IntVec2 | null = null;
  let bestDist = Infinity;
  for (let z = b.iz0; z <= b.iz1; z += 1) {
    for (let x = b.ix0; x <= b.ix1; x += 1) {
      if (!isSpinePassable(b, x, z, shaft, structuralOccupied)) continue;
      const d = Math.abs(x - tx) + Math.abs(z - tz);
      if (d < bestDist) {
        bestDist = d;
        best = [x, z];
      }
    }
  }
  return best;
};

interface SpineDijkstraGrid {
  readonly b: SpineBounds;
  readonly w: number;
  readonly h: number;
  readonly flags: Uint8Array;
  readonly dist: Float64Array;
  readonly prev: Int32Array;
  readonly heap: MinHeap;
}

const buildSpineGrid = (
  b: SpineBounds,
  shaft: ReadonlySet<number>,
  structuralOccupied: OccupiedMap,
  platforms: ReadonlySet<number>,
): SpineDijkstraGrid => {
  const w = Math.max(0, b.ix1 - b.ix0 + 1);
  const h = Math.max(0, b.iz1 - b.iz0 + 1);
  const n = w * h;
  const flags = new Uint8Array(n);
  for (let z = b.iz0; z <= b.iz1; z += 1) {
    const row = (z - b.iz0) * w;
    for (let x = b.ix0; x <= b.ix1; x += 1) {
      const k = packCellKey(x, z);
      if (
        shaft.has(k) ||
        isCellBlockedAt(structuralOccupied, k, { y0: b.floorY, y1: b.floorY + 1.8 })
      ) {
        continue;
      }
      const wallBias = x === b.ix0 || x === b.ix1 || z === b.iz0 || z === b.iz1 ? 2 : 0;
      const platBias = platforms.has(k) ? 4 : 0;
      flags[row + (x - b.ix0)] = 1 | wallBias | platBias;
    }
  }
  return {
    b,
    w,
    h,
    flags,
    dist: new Float64Array(n),
    prev: new Int32Array(n),
    heap: new MinHeap(n),
  };
};

const relaxGridNeighbors = (g: SpineDijkstraGrid, curIdx: number, curD: number): void => {
  const cx = curIdx % g.w;
  const cz = (curIdx / g.w) | 0;
  for (const [dx, dz] of DIRS_4) {
    const [nx, nz] = [cx + dx, cz + dz];
    if (nx < 0 || nx >= g.w || nz < 0 || nz >= g.h) continue;
    const nIdx = nz * g.w + nx;
    const f = g.flags[nIdx]!;
    if ((f & 1) === 0) continue;
    const nextD = curD + 10 + ((f >> 1) & 1) + (f & 4 ? 3 : 0);
    if (nextD < g.dist[nIdx]!) {
      g.dist[nIdx] = nextD;
      g.prev[nIdx] = curIdx;
      g.heap.push(nIdx, nextD);
    } else if (nextD === g.dist[nIdx]! && curIdx < g.prev[nIdx]!) {
      g.prev[nIdx] = curIdx;
    }
  }
};

const traceShortestSpinePath = (
  g: SpineDijkstraGrid,
  from: IntVec2,
  to: IntVec2,
): readonly IntVec2[] => {
  const startIdx = (from[1] - g.b.iz0) * g.w + (from[0] - g.b.ix0);
  const goalIdx = (to[1] - g.b.iz0) * g.w + (to[0] - g.b.ix0);
  if (g.w <= 0 || g.h <= 0) return [];
  g.dist.fill(Infinity);
  g.prev.fill(-1);
  g.heap.clear();
  g.dist[startIdx] = 0;
  g.heap.push(startIdx, 0);
  while (g.heap.size > 0) {
    const curIdx = g.heap.popIndex();
    const curD = g.heap.lastPriority;
    if (curIdx === goalIdx) break;
    if (curD <= g.dist[curIdx]!) relaxGridNeighbors(g, curIdx, curD);
  }
  if (g.prev[goalIdx] === -1 && startIdx !== goalIdx) return [];
  const path: IntVec2[] = [];
  for (let cur = goalIdx; cur !== -1; cur = g.prev[cur]!) {
    path.push([g.b.ix0 + (cur % g.w), g.b.iz0 + ((cur / g.w) | 0)]);
  }
  return path.reverse();
};

const findAnchorForOpening = (
  op: InteriorOpeningSpan,
  b: SpineBounds,
  shaft: ReadonlySet<number>,
  structuralOccupied: OccupiedMap,
): IntVec2 | null => {
  if (op.kind === 'window' || op.kind === 'bay_window' || op.from[1] > b.floorY + 1) return null;
  const [ix, , iz] = openingInwardCell(op);
  return isSpinePassable(b, ix, iz, shaft, structuralOccupied)
    ? [ix, iz]
    : nearestPassable(b, ix, iz, shaft, structuralOccupied);
};

const collectSpineAnchors = (
  room: InteriorRoomInput,
  b: SpineBounds,
  shaft: ReadonlySet<number>,
  structuralOccupied: OccupiedMap,
): { readonly center: IntVec2 | null; readonly terminals: readonly IntVec2[] } => {
  const center = nearestPassable(
    b,
    Math.floor((b.ix0 + b.ix1) / 2),
    Math.floor((b.iz0 + b.iz1) / 2),
    shaft,
    structuralOccupied,
  );
  const terminals: IntVec2[] = [];
  const seen = new Set<number>();
  const push = (pt: IntVec2 | null): void => {
    if (!pt) return;
    const k = packCellKey(pt[0], pt[1]);
    if (seen.has(k)) return;
    seen.add(k);
    terminals.push(pt);
  };
  for (const op of room.openings) push(findAnchorForOpening(op, b, shaft, structuralOccupied));
  for (const st of room.stairs ?? []) {
    const e0 = st.entry_cells.find((c) => c[1] === b.floorY && inBounds(b, c[0], c[2]));
    const x0 = st.exit_cells.find((c) => c[1] === b.floorY && inBounds(b, c[0], c[2]));
    push(e0 ? [e0[0], e0[2]] : null);
    push(x0 ? [x0[0], x0[2]] : null);
  }
  return { center, terminals };
};

const traceSpineCorridors = (
  b: ReturnType<typeof roomSpineBounds>,
  center: IntVec2 | null,
  terminals: readonly IntVec2[],
  stairShaftCells: ReadonlySet<number>,
  structuralOccupied: OccupiedMap,
  platforms: ReadonlySet<number>,
  singleDeadEnd: boolean,
): ReadonlySet<number> => {
  const corridorCells = new Set<number>();
  const grid = buildSpineGrid(b, stairShaftCells, structuralOccupied, platforms);
  const addPath = (path: readonly IntVec2[]): void => {
    for (const [px, pz] of path) corridorCells.add(packCellKey(px, pz));
  };
  if (center) {
    for (const t of terminals) {
      const path = traceShortestSpinePath(grid, center, t);
      addPath(singleDeadEnd ? path.slice(1) : path);
    }
  }
  for (let i = 0; i + 1 < terminals.length; i += 1) {
    addPath(traceShortestSpinePath(grid, terminals[i]!, terminals[i + 1]!));
  }
  return corridorCells;
};

/** Builds and locks the room Circulation Spine (doorways, stair landings, central corridors). */
export const buildCirculationSpine = (
  room: InteriorRoomInput,
  structuralOccupied: OccupiedMap,
): CirculationSpine => {
  const b = roomSpineBounds(room);
  const doorwayClearCells = collectDoorwayClearSet(room, b);
  const { stairEntryCells, stairExitCells, stairShaftCells, stairHeadroomCells } =
    collectStairMasks(room, b);
  const platforms = collectPlatformCells(room);
  const { center, terminals } = collectSpineAnchors(room, b, stairShaftCells, structuralOccupied);
  const singleDeadEnd = terminals.length === 1 && (room.stairs ?? []).length === 0;
  const corridorCells = traceSpineCorridors(
    b,
    center,
    terminals,
    stairShaftCells,
    structuralOccupied,
    platforms,
    singleDeadEnd,
  );
  const spineCells = new Set<number>([
    ...doorwayClearCells,
    ...stairEntryCells,
    ...stairExitCells,
    ...corridorCells,
  ]);
  const wallSkipCells = new Set<number>([
    ...stairShaftCells,
    ...stairEntryCells,
    ...stairExitCells,
  ]);
  const lockedMap: OccupiedMap = new Map();
  for (const k of spineCells) addOccupied(lockedMap, k, b.floorY, b.floorY + 2);
  for (const k of stairShaftCells) addOccupied(lockedMap, k, b.floorY, b.ceilY);
  return {
    spineCells,
    doorwayClearCells,
    stairEntryCells,
    stairExitCells,
    stairShaftCells,
    stairHeadroomCells,
    wallSkipCells,
    corridorCells,
    lockedMap,
  };
};

const checkStairSideGate = (
  room: InteriorRoomInput,
  grid: ReturnType<typeof buildWalkGrid>,
  kind: 'entry' | 'exit',
): InteriorAuditGate => {
  const blocked: string[] = [];
  for (const st of room.stairs ?? []) {
    for (const [x, y, z] of kind === 'entry' ? st.entry_cells : st.exit_cells) {
      if (y === grid.floorY && !isCellPassable(grid, x, z))
        blocked.push(`${st.id}@(${x},${y},${z})`);
    }
  }
  const label = kind === 'entry' ? 'bottom entry' : 'top exit';
  return {
    id: kind === 'entry' ? 'stair_entry_blocked' : 'stair_exit_blocked',
    passed: blocked.length === 0,
    message:
      blocked.length === 0
        ? `All staircase ${label} landings are clear and inside walkable room bounds.`
        : `Blocked staircase ${label}: ${blocked.join(', ')}.`,
    fix: `Keep >= 2 walkable blocks clear in front of every staircase ${label}.`,
    targets: blocked,
  };
};

const collectFloorStairTargets = (
  room: InteriorRoomInput,
  floorY: number,
): readonly { readonly id: string; readonly cell: IntVec3 }[] => {
  const targets: { readonly id: string; readonly cell: IntVec3 }[] = [];
  for (const st of room.stairs ?? []) {
    const c =
      st.entry_cells.find((p) => p[1] === floorY) ?? st.exit_cells.find((p) => p[1] === floorY);
    if (c) targets.push({ id: st.id, cell: c });
  }
  return targets;
};

const checkDoorToStairGate = (
  room: InteriorRoomInput,
  grid: ReturnType<typeof buildWalkGrid>,
): InteriorAuditGate => {
  const doors = room.openings.filter(
    (o) =>
      (o.kind === 'door' || o.kind === 'arch' || o.kind === 'arcade') &&
      o.from[1] <= grid.floorY + 1,
  );
  const stairTargets = collectFloorStairTargets(room, grid.floorY);
  const broken: string[] = [];
  if (doors.length > 0 && stairTargets.length > 0) {
    for (const op of doors) {
      const reached = new Set(
        runCirculationBfs(grid, [openingInwardCell(op)]).map(([x, , z]) => packCellKey(x, z)),
      );
      for (const st of stairTargets) {
        if (!reached.has(packCellKey(st.cell[0], st.cell[2]))) broken.push(`${op.id}->${st.id}`);
      }
    }
  }
  return {
    id: 'door_to_stair_disconnected',
    passed: broken.length === 0,
    message:
      broken.length === 0
        ? 'All room doorways connect cleanly to staircase landings.'
        : `Disconnected door-to-stair paths: ${broken.join(', ')}.`,
    fix: 'Ensure the Circulation Spine connects every doorway to every staircase without furniture obstruction.',
    targets: broken,
  };
};

/** Evaluates stair entry/exit clearance and door-to-stair connectivity hard gates for one room. */
export const evaluateInteriorCirculationGates = (
  room: InteriorRoomInput,
  ir: InteriorSubVoxelIR,
): readonly InteriorAuditGate[] => {
  const grid = buildWalkGrid(room, ir.boxes);
  return [
    checkStairSideGate(room, grid, 'entry'),
    checkStairSideGate(room, grid, 'exit'),
    checkDoorToStairGate(room, grid),
  ];
};
