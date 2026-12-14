import type { GridState } from '../../../compiler/structure/tiles/blocks';
import { stateParts } from '../../../project/structure/block';
import type { StructureGrid } from '../contract';
import { readFacing, voxelAt } from '../gridQuery';
import { describeBlockState, type BlockDescriptor } from '../tiles/blocks';
import {
  type PhysicsState,
  type LocalBox16,
  blockCollisionBoxes,
  blockSolidBoxes,
} from './collisionBoxes';

/**
 * Structure physics authority: collider geometry, stand cells and step rises all derive from
 * the block catalog (`passable`, `climbable`, `standable`) and the mesher's per-shape boxes.
 * Colliders, navigation, the circulation audit and the interior support audit read only this module.
 */

/** Tallest rise a walking body may take without jumping, in blocks. */
export const MAX_STEP_HEIGHT = 0.5;
export const physicsStates = (states: readonly GridState[]): readonly PhysicsState[] =>
  states.map((s) => {
    const parsed = stateParts(s);
    return { parsed, facing: readFacing(parsed.properties) };
  });

type PhysicsVoxelGrid = Pick<StructureGrid, 'size'> & { readonly voxels: ArrayLike<number> };

const inBoundsBlockAt = (
  grid: PhysicsVoxelGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): BlockDescriptor | undefined => {
  const [w, , d] = grid.size;
  const v = grid.voxels[(y * d + z) * w + x]!;
  return v > 0 ? descriptors[v] : undefined;
};

/** Collision boxes of the block in one grid cell, with fence/wall/pane arms resolved. */
export const cellCollisionBoxes = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  states: readonly PhysicsState[],
  x: number,
  y: number,
  z: number,
): readonly LocalBox16[] => {
  const [w, , d] = grid.size;
  const v = grid.voxels[(y * d + z) * w + x]!;
  if (v <= 0) return [];
  const desc = descriptors[v]!;
  return blockCollisionBoxes(desc, states[v]!);
};

/** Reads the visible solid boxes of a grid cell; empty, passable and outside cells have none. */
export type CellSolids = (x: number, y: number, z: number) => readonly LocalBox16[];

/** Authoritative collision boxes and floor stand-surface query bound to one final voxel grid. */
export interface GridOccupancyQuery {
  /** Visible solid geometry for the support audit. */
  readonly solidAt: CellSolids;
  /** Collision boxes of a cell in 1/16 block units; empty for air, outside, and passable blocks. */
  readonly collisionAt: (x: number, y: number, z: number) => readonly LocalBox16[];
  /** True when a standing body at (x, y, z) is held by a standable block below or climbable here. */
  readonly isFloorSupported: (x: number, y: number, z: number) => boolean;
}

type CellBlock = BlockDescriptor | undefined;

/** Mutable evaluation grids grow their palette while operations run. */
export const evaluationBlockAt = (
  grid: PhysicsVoxelGrid & { readonly states: readonly GridState[] },
  x: number,
  y: number,
  z: number,
): CellBlock => {
  const index = voxelAt(grid, x, y, z);
  return index > 0 ? describeBlockState(grid.states[index]!) : undefined;
};

export const hasStandSupport = (below: CellBlock, feet: CellBlock): boolean =>
  below?.standable === true || feet?.climbable === true;

/** Offset of the first obstruction in a two-block walking body. */
export const bodyObstruction = (feet: CellBlock, head: CellBlock): 0 | 1 | undefined => {
  if (feet && !feet.passable) return 0;
  if (head && !head.passable) return 1;
  return undefined;
};

/** Binds voxel collision and stand-surface queries to a voxel grid whose block states are final. */
export const gridOccupancyQuery = (
  grid: PhysicsVoxelGrid & { readonly states: readonly GridState[] },
): GridOccupancyQuery => {
  const descriptors = grid.states.map(describeBlockState);
  const states = physicsStates(grid.states);
  const [w, h, d] = grid.size;
  return {
    solidAt: (x, y, z) => {
      const v = voxelAt(grid, x, y, z);
      return v <= 0 ? [] : blockSolidBoxes(descriptors[v]!, states[v]!);
    },
    collisionAt: (x, y, z) => {
      const v = voxelAt(grid, x, y, z);
      if (v <= 0) return [];
      return blockCollisionBoxes(descriptors[v]!, states[v]!);
    },
    isFloorSupported: (x, y, z) =>
      x >= 0 &&
      x < w &&
      y >= 1 &&
      y < h &&
      z >= 0 &&
      z < d &&
      hasStandSupport(
        inBoundsBlockAt(grid, descriptors, x, y - 1, z),
        inBoundsBlockAt(grid, descriptors, x, y, z),
      ),
  };
};

/** A 1x2x1 body fits in (x, y..y+1, z) and is held there by a standable block or a climbable. */
export const isStandCell = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 1 || y + 1 >= h || z < 0 || z >= d) return false;
  const feet = inBoundsBlockAt(grid, descriptors, x, y, z);
  if (bodyObstruction(feet, inBoundsBlockAt(grid, descriptors, x, y + 1, z)) !== undefined)
    return false;
  return hasStandSupport(inBoundsBlockAt(grid, descriptors, x, y - 1, z), feet);
};

/** Surface top (1/16 units) of each 4x4 column of a block's collision boxes. */
const columnTops = (boxes: readonly LocalBox16[]): readonly number[] => {
  const tops = new Array<number>(16).fill(0);
  for (let j = 0; j < 4; j += 1) {
    for (let i = 0; i < 4; i += 1) {
      const [cx, cz] = [i * 4 + 2, j * 4 + 2];
      for (const b of boxes) {
        if (cx < b.from[0] || cx > b.to[0] || cz < b.from[2] || cz > b.to[2]) continue;
        tops[j * 4 + i] = Math.max(tops[j * 4 + i]!, b.to[1]);
      }
    }
  }
  return tops;
};

/** Column indices along the block edge facing grid direction (dx, dz). */
const edgeColumns = (dx: number, dz: number): readonly number[] => {
  const out: number[] = [];
  for (let k = 0; k < 4; k += 1) {
    if (dz < 0) out.push(k);
    else if (dz > 0) out.push(12 + k);
    else if (dx > 0) out.push(k * 4 + 3);
    else out.push(k * 4);
  }
  return out;
};

const edgeHeight = (
  boxes: readonly LocalBox16[],
  dx: number,
  dz: number,
  pick: 'min' | 'max',
): number => {
  const tops = columnTops(boxes);
  const vals = edgeColumns(dx, dz).map((c) => tops[c]!);
  return (pick === 'min' ? Math.min(...vals) : Math.max(...vals)) / 16;
};

/**
 * Surface rise, in blocks, of moving a standing body from (cx, cy, cz) to the neighbour column
 * (nx, nz) at body level cy + dy. The body leaves over the highest point of its support's edge
 * and enters over the lowest point of the target support's facing edge.
 */
export const stepRise = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  states: readonly PhysicsState[],
  from: readonly [number, number, number],
  nx: number,
  nz: number,
  dy: 0 | 1,
): number => {
  const [cx, cy, cz] = from;
  const [dx, dz] = [nx - cx, nz - cz];
  const support = cellCollisionBoxes(grid, descriptors, states, cx, cy - 1, cz);
  const leave = cy - 1 + (support.length > 0 ? edgeHeight(support, dx, dz, 'max') : 1);
  const targetY = cy + dy - 1;
  const target = cellCollisionBoxes(grid, descriptors, states, nx, targetY, nz);
  const enter = targetY + (target.length > 0 ? edgeHeight(target, -dx, -dz, 'min') : 1);
  return enter - leave;
};
