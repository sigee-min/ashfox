import { readCell, writeCell, type BrickField } from '../../compiler/structure/bricks';
import type { StructureGrid, StructureRoomMeta } from '../../compiler/structure/contract';
import { classifyRoomCell, voxelAt } from '../../compiler/structure/spatial';
import type { GridState } from '../../compiler/structure/tiles';
import { stateParts } from '../../project/structure/block';
import type { CardinalFacing, IntVec3 } from '../../project/structure/contract';
import { readFacing } from '../../project/structure/facings';

import { describeBlockState, type BlockDescriptor } from '../../compiler/structure/tiles';

export interface StairInfo {
  readonly facing: CardinalFacing;
  readonly half: 'bottom' | 'top';
  readonly shape: string;
}

const readStairInfo = (state: GridState): StairInfo => {
  const { properties } = stateParts(state);
  const facing = readFacing(properties);
  const half = properties.half === 'top' ? 'top' : 'bottom';
  return { facing, half, shape: properties.shape ?? 'straight' };
};

export interface PaletteStateMeta {
  readonly baseId: string;
  readonly descriptor: BlockDescriptor;
  readonly isDoor: boolean;
  readonly isStair: boolean;
  readonly stairInfo: StairInfo | null;
  readonly isSlab: boolean;
  readonly isTopSlab: boolean;
  readonly isLadder: boolean;
  readonly isPassable: boolean;
  readonly canStandOn: boolean;
  readonly isRoofCover: boolean;
  readonly isWallBarrier: boolean;
  readonly isOpening: boolean;
}

const isRoofCapable = (desc: BlockDescriptor): boolean => {
  if (desc.solidOpaque || desc.shape === 'stair' || desc.shape === 'slab') return true;
  if (desc.shape === 'trapdoor' || desc.shape === 'door') return true;
  if (desc.shape === 'full' && desc.boundary === 'porous') return true;
  return desc.shape === 'full' && desc.boundary === 'transmitting';
};

const isBarrierBlock = (
  index: number,
  desc: BlockDescriptor,
  isPassable: boolean,
  isDoor: boolean,
): boolean => {
  if (index <= 0) return false;
  if (isDoor || desc.shape === 'pane' || desc.shape === 'wall' || desc.shape === 'fence')
    return true;
  return !isPassable;
};

export const voxelIdx = (
  grid: { readonly size: IntVec3 },
  x: number,
  y: number,
  z: number,
): number => (y * grid.size[2] + z) * grid.size[0] + x;

export const voxelCoords = (
  grid: { readonly size: IntVec3 },
  idx: number,
): readonly [number, number, number] => {
  const [w, , d] = grid.size;
  return [idx % w, Math.floor(idx / (w * d)), Math.floor(idx / w) % d];
};

/** Returns decoded palette metadata for an in-bounds non-air voxel, or null. */
export const voxelMetaAt = (
  grid: StructureGrid,
  paletteMeta: readonly PaletteStateMeta[],
  x: number,
  y: number,
  z: number,
): PaletteStateMeta | null => {
  const st = voxelAt(grid, x, y, z);
  return st > 0 ? paletteMeta[st]! : null;
};

/** Expands a seeded queue over connected non-air voxels using `offsets`; returns total reached. */
export const floodSolidVoxels = (
  grid: StructureGrid,
  visited: BrickField,
  queue: number[],
  offsets: readonly IntVec3[],
): number => {
  const [w, h, d] = grid.size;
  for (let head = 0; head < queue.length; head += 1) {
    const [cx, cy, cz] = voxelCoords(grid, queue[head]!);
    for (const [dx, dy, dz] of offsets) {
      const [nx, ny, nz] = [cx + dx, cy + dy, cz + dz];
      if (nx < 0 || nx >= w || ny < 0 || ny >= h || nz < 0 || nz >= d) continue;
      const next = (ny * d + nz) * w + nx;
      if (readCell(visited, next) !== 0 || readCell(grid.voxels, next) <= 0) continue;
      writeCell(visited, next, 1);
      queue.push(next);
    }
  }
  return queue.length;
};

/** Visits every boundary (x, z) column of a w × d grid once. */
export const visitPerimeterCols = (
  w: number,
  d: number,
  visit: (x: number, z: number) => void,
): void => {
  for (let x = 0; x < w; x += 1) {
    visit(x, 0);
    if (d > 1) visit(x, d - 1);
  }
  for (let z = 1; z < d - 1; z += 1) {
    visit(0, z);
    if (w > 1) visit(w - 1, z);
  }
};

/** Visits every in-bounds interior cell of `room`; return `true` to stop early. */
export const visitRoomInterior = (
  grid: StructureGrid,
  room: StructureRoomMeta,
  visit: (x: number, y: number, z: number, idx: number) => boolean | void,
): boolean => {
  const [w, h, d] = grid.size;
  const [x0, x1] = [Math.max(0, room.from[0] + 1), Math.min(w - 1, room.to[0] - 1)];
  const [y0, y1] = [Math.max(1, room.from[1] + 1), Math.min(h - 2, room.to[1] - 1)];
  const [z0, z1] = [Math.max(0, room.from[2] + 1), Math.min(d - 1, room.to[2] - 1)];
  for (let y = y0; y <= y1; y += 1) {
    for (let z = z0; z <= z1; z += 1) {
      for (let x = x0; x <= x1; x += 1) {
        if (classifyRoomCell(room, x, y, z) !== 'interior') continue;
        if (visit(x, y, z, (y * d + z) * w + x)) return true;
      }
    }
  }
  return false;
};

/** Pre-decodes every palette entry once so voxel passes stay O(1) per cell. */
export const buildPaletteMeta = (states: readonly GridState[]): readonly PaletteStateMeta[] =>
  states.map((state, index) => {
    const descriptor = describeBlockState(state);
    if (index === 0) {
      return {
        baseId: state.block,
        descriptor,
        isDoor: false,
        isStair: false,
        stairInfo: null,
        isSlab: false,
        isTopSlab: false,
        isLadder: false,
        isPassable: true,
        canStandOn: false,
        isRoofCover: false,
        isWallBarrier: false,
        isOpening: false,
      };
    }
    const baseId = state.block;
    const isDoor = descriptor.shape === 'door';
    const isStair = descriptor.shape === 'stair';
    const isSlab = descriptor.shape === 'slab';
    const isLadder = descriptor.climbable;
    const isPassable = descriptor.passable;
    const canStandOn = descriptor.standable;
    const isRoofCover = isRoofCapable(descriptor);
    const isWallBarrier = isBarrierBlock(index, descriptor, isPassable, isDoor);
    const isOpening =
      isDoor || descriptor.shape === 'pane' || descriptor.boundary === 'transmitting';
    return {
      baseId,
      descriptor,
      isDoor,
      isStair,
      stairInfo: isStair ? readStairInfo(state) : null,
      isSlab,
      isTopSlab: isSlab && state.properties?.type === 'top',
      isLadder,
      isPassable,
      canStandOn,
      isRoofCover,
      isWallBarrier,
      isOpening,
    };
  });
