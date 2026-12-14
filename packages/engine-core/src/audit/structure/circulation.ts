import type { GridState } from '../../compiler/structure/tiles/blocks';
import { stateParts } from '../../project/structure/block';
import { round2, round4 } from '@ashfox/internal-contracts';
import type { StructureGrid } from '../../compiler/structure/contract';
import { classifyRoomCell, isEnclosedRoom } from '../../compiler/structure/ops/octagon';

import { canStandAt, isPassableAt, runCirculationBfs } from './circulationBfs';
import type { PaletteStateMeta } from './paletteMeta';
import { evaluateGridStairGates } from './stairGates';

export interface CirculationResult {
  readonly walkableCells: number;
  readonly reachableCells: number;
  readonly walkableReachRatio: number;
  readonly avgInteriorHeadroom: number;
  readonly accessibleDoorways: number;
  readonly accessibleDoorwayIds: readonly string[];
  readonly declaredDoorways: number;
  readonly unreachableRooms: readonly string[];
  readonly unreachableFloors: readonly string[];
  readonly verticalConnectors: number;
  readonly stairEntryBlocked: readonly string[];
  readonly stairExitBlocked: readonly string[];
  readonly doorToStairDisconnected: readonly string[];
}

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

const buildLowerDoorStateMask = (
  states: readonly GridState[],
  paletteMeta: readonly PaletteStateMeta[],
): Uint8Array => {
  const mask = new Uint8Array(states.length);
  for (let i = 1; i < states.length; i += 1) {
    if (!paletteMeta[i]!.isDoor) continue;
    if (stateParts(states[i]!).properties.half !== 'upper') mask[i] = 1;
  }
  return mask;
};

const isLowerDoorPortalAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  lowerDoorMask: Uint8Array,
  idx: number,
  layerSize: number,
): boolean => {
  const st = grid.voxels[idx]!;
  if (st <= 0 || lowerDoorMask[st] !== 1) return false;
  if (idx < layerSize) return true;
  const below = grid.voxels[idx - layerSize]!;
  return !(below > 0 && paletteMeta[below]!.isDoor);
};

const doorPortalId = (
  idx: number,
  w: number,
  d: number,
  layerSize: number,
  originY: number,
): string => {
  const x = idx % w;
  const z = Math.floor(idx / w) % d;
  const y = Math.floor(idx / layerSize) + originY;
  return `door(${x},${y},${z})`;
};

const tallyReachedAndDoors = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  walkableMask: Uint8Array,
  visited: Uint8Array,
): {
  readonly reachableCells: number;
  readonly accessibleDoorwayIds: readonly string[];
} => {
  const [w, _h, d] = grid.size;
  const layerSize = w * d;
  const originY = grid.originY ?? 0;
  const lowerDoorMask = buildLowerDoorStateMask(grid.states, paletteMeta);
  let reachableCells = 0;
  const accessibleDoorwayIds: string[] = [];
  for (let idx = 0; idx < walkableMask.length; idx += 1) {
    if (visited[idx] !== 1) continue;
    if (walkableMask[idx] === 1) reachableCells += 1;
    if (isLowerDoorPortalAt(grid, paletteMeta, lowerDoorMask, idx, layerSize)) {
      accessibleDoorwayIds.push(doorPortalId(idx, w, d, layerSize, originY));
    }
  }
  return { reachableCells, accessibleDoorwayIds };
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
  const declaredDoorways = grid.openings.filter((o) => o.kind === 'door').length;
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
    accessibleDoorways: reached.accessibleDoorwayIds.length,
    accessibleDoorwayIds: reached.accessibleDoorwayIds,
    declaredDoorways,
    unreachableRooms,
    unreachableFloors,
    verticalConnectors: scan.verticalConnectors,
    ...stairGates,
  };
};
