import type { Vec3 } from '../../../model/identity';
import type { CardinalFacing } from '../../../project/structure/contract';
import { parseBlockState, type ParsedBlockState } from '../../../project/structure/state';
import type { StructureGrid } from '../contract';
import { connectsShape, ironBarsBoxes, shapeBoxSpecs } from '../mesh/shapes';
import type { BlockDescriptor } from '../tiles/blocks';

/**
 * Structure physics authority: collider geometry, stand cells and step rises all derive from
 * the block catalog (`passable`, `climbable`, `standable`) and the mesher's per-shape boxes.
 * Colliders, navigation and the circulation audit read only this module.
 */

/** Tallest rise a walking body may take without jumping, in blocks. */
export const MAX_STEP_HEIGHT = 0.5;

/** Local collision box in 1/16 block units; y may exceed 16 (fence and wall posts). */
interface CollisionBox16 {
  readonly from: Vec3;
  readonly to: Vec3;
}

export interface PhysicsState {
  readonly parsed: ParsedBlockState;
  readonly facing: CardinalFacing;
}

/** Fence and wall colliders stand 1.5 blocks tall so a body cannot step or jump over them. */
const BARRIER_HEIGHT_16 = 24;
const FULL_BOX: readonly CollisionBox16[] = [{ from: [0, 0, 0], to: [16, 16, 16] }];
/** Furniture-like shapes collide as one bounding box of their visible parts. */
const BOUNDED_SHAPES = new Set<BlockDescriptor['shape']>([
  'bed',
  'chest',
  'anvil',
  'table',
  'campfire',
  'chain',
]);

export const physicsStates = (states: readonly string[]): readonly PhysicsState[] =>
  states.map((s) => {
    const parsed = parseBlockState(s);
    const f = parsed.properties.facing;
    return { parsed, facing: f === 'south' || f === 'east' || f === 'west' ? f : 'north' };
  });

const boundsOf = (boxes: readonly CollisionBox16[]): readonly CollisionBox16[] => {
  if (boxes.length <= 1) return boxes;
  const from: [number, number, number] = [16, 16, 16];
  const to: [number, number, number] = [0, 0, 0];
  for (const b of boxes) {
    for (let a = 0; a < 3; a += 1) {
      from[a] = Math.min(from[a]!, b.from[a]!);
      to[a] = Math.max(to[a]!, b.to[a]!);
    }
  }
  return [{ from, to }];
};

const raiseBarrier = (boxes: readonly CollisionBox16[]): readonly CollisionBox16[] => {
  const seen = new Set<string>();
  const out: CollisionBox16[] = [];
  for (const b of boxes) {
    const box: CollisionBox16 = {
      from: [b.from[0], 0, b.from[2]],
      to: [b.to[0], BARRIER_HEIGHT_16, b.to[2]],
    };
    const key = `${box.from.join(',')}:${box.to.join(',')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(box);
  }
  return out;
};

const strip = (boxes: readonly CollisionBox16[]): readonly CollisionBox16[] =>
  boxes.map((b) => ({ from: b.from, to: b.to }));

/** Collision boxes of one block, from its shape and state; passable blocks have none. */
export const blockCollisionBoxes = (
  desc: BlockDescriptor,
  state: PhysicsState,
  conns: readonly boolean[],
): readonly CollisionBox16[] => {
  if (desc.passable || desc.shape === 'air') return [];
  if (desc.shape === 'full') return FULL_BOX;
  if (desc.shape === 'pane') return strip(ironBarsBoxes(state.parsed.properties, conns));
  const specs = strip(shapeBoxSpecs(desc, state.parsed, state.facing, conns));
  if (desc.shape === 'fence' || desc.shape === 'wall') return raiseBarrier(specs);
  return BOUNDED_SHAPES.has(desc.shape) ? boundsOf(specs) : specs;
};

const NEIGHBOR_XZ: readonly (readonly [number, number])[] = [
  [0, -1],
  [0, 1],
  [1, 0],
  [-1, 0],
];

const descAt = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): BlockDescriptor | undefined => {
  const [w, h, d] = grid.size;
  if (x < 0 || x >= w || y < 0 || y >= h || z < 0 || z >= d) return undefined;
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
): readonly CollisionBox16[] => {
  const [w, , d] = grid.size;
  const v = grid.voxels[(y * d + z) * w + x]!;
  if (v <= 0) return [];
  const desc = descriptors[v]!;
  const conns = NEIGHBOR_XZ.map(([dx, dz]) =>
    connectsShape(descAt(grid, descriptors, x + dx, y, z + dz), desc.shape),
  );
  return blockCollisionBoxes(desc, states[v]!, conns);
};

const isBodyClear = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, , d] = grid.size;
  const v = grid.voxels[(y * d + z) * w + x]!;
  return v <= 0 || descriptors[v]!.passable;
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
  if (!isBodyClear(grid, descriptors, x, y, z)) return false;
  if (!isBodyClear(grid, descriptors, x, y + 1, z)) return false;
  if (descAt(grid, descriptors, x, y - 1, z)?.standable) return true;
  return descAt(grid, descriptors, x, y, z)?.climbable === true;
};

/** Surface top (1/16 units) of each 4x4 column of a block's collision boxes. */
const columnTops = (boxes: readonly CollisionBox16[]): readonly number[] => {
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
  boxes: readonly CollisionBox16[],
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
