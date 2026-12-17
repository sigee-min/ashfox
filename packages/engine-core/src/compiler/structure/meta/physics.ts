import { shapeBoxSpecs } from '../mesh/subvoxel';
import { ironBarsBoxes } from '../mesh/shapes';
import type { Vec3 } from '../../../model/identity';
import { stateParts } from '../../../project/structure/block';
import type { CardinalFacing } from '../../../project/structure/contract';
import type { ParsedBlockState } from '../../../project/structure/state';
import type { StructureGrid } from '../contract';
import { readFacing, voxelAt } from '../spatial';
import { describeBlockState, type BlockDescriptor, type GridState } from '../tiles';

// --- Block physics & collision boxes ---

export interface LocalBox16 {
  readonly from: Vec3;
  readonly to: Vec3;
}

export interface PhysicsState {
  readonly parsed: ParsedBlockState;
  readonly facing: CardinalFacing;
}

export const MAX_STEP_HEIGHT = 0.5;
const BARRIER_HEIGHT_16 = 24;
const FULL_BOX: readonly LocalBox16[] = [{ from: [0, 0, 0], to: [16, 16, 16] }];
const BOUNDED_SHAPES = new Set<BlockDescriptor['shape']>(['boxes', 'post']);

const boundsOf = (boxes: readonly LocalBox16[]): readonly LocalBox16[] => {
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

const raiseBarrier = (boxes: readonly LocalBox16[]): readonly LocalBox16[] => {
  const seen = new Set<string>();
  const out: LocalBox16[] = [];
  for (const b of boxes) {
    const box: LocalBox16 = {
      from: [b.from[0], 0, b.from[2]],
      to: [b.to[0], BARRIER_HEIGHT_16, b.to[2]],
    };
    const key = `${box.from.join(',')}:${box.to.join(',')}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(box);
    }
  }
  return out;
};

const stripBoxes = (boxes: readonly LocalBox16[]): readonly LocalBox16[] =>
  boxes.map((b) => ({ from: b.from, to: b.to }));

const blockSolidBoxes = (desc: BlockDescriptor, state: PhysicsState): readonly LocalBox16[] => {
  if (desc.passable || desc.shape === 'air') return [];
  if (desc.shape === 'full') return FULL_BOX;
  if (desc.shape === 'pane') return stripBoxes(ironBarsBoxes(state.parsed.properties));
  return stripBoxes(shapeBoxSpecs(desc, state.parsed, state.facing));
};

const blockCollisionBoxes = (desc: BlockDescriptor, state: PhysicsState): readonly LocalBox16[] => {
  const solids = blockSolidBoxes(desc, state);
  if (desc.shape === 'fence' || desc.shape === 'wall') return raiseBarrier(solids);
  return BOUNDED_SHAPES.has(desc.shape) ? boundsOf(solids) : solids;
};

export const physicsStates = (states: readonly GridState[]): readonly PhysicsState[] =>
  states.map((s) => {
    const parsed = stateParts(s);
    return { parsed, facing: readFacing(parsed.properties) };
  });

type PhysicsVoxelGrid = Pick<StructureGrid, 'size'> & { readonly voxels: ArrayLike<number> };
type CellBlock = BlockDescriptor | undefined;

const inBoundsBlockAt = (
  grid: PhysicsVoxelGrid,
  descriptors: readonly BlockDescriptor[],
  x: number,
  y: number,
  z: number,
): CellBlock => {
  const [w, , d] = grid.size;
  const v = grid.voxels[(y * d + z) * w + x]!;
  return v > 0 ? descriptors[v] : undefined;
};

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
  return v <= 0 ? [] : blockCollisionBoxes(descriptors[v]!, states[v]!);
};

export type CellSolids = (x: number, y: number, z: number) => readonly LocalBox16[];

export interface GridOccupancyQuery {
  readonly solidAt: CellSolids;
  readonly collisionAt: (x: number, y: number, z: number) => readonly LocalBox16[];
  readonly isFloorSupported: (x: number, y: number, z: number) => boolean;
}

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

export const bodyObstruction = (feet: CellBlock, head: CellBlock): 0 | 1 | undefined =>
  feet && !feet.passable ? 0 : head && !head.passable ? 1 : undefined;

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
      return v <= 0 ? [] : blockCollisionBoxes(descriptors[v]!, states[v]!);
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

const columnTops = (boxes: readonly LocalBox16[]): readonly number[] => {
  const tops = new Array<number>(16).fill(0);
  for (let j = 0; j < 4; j += 1) {
    for (let i = 0; i < 4; i += 1) {
      const [cx, cz] = [i * 4 + 2, j * 4 + 2];
      for (const b of boxes) {
        if (cx >= b.from[0] && cx <= b.to[0] && cz >= b.from[2] && cz <= b.to[2])
          tops[j * 4 + i] = Math.max(tops[j * 4 + i]!, b.to[1]);
      }
    }
  }
  return tops;
};

const edgeHeight = (
  boxes: readonly LocalBox16[],
  dx: number,
  dz: number,
  pick: 'min' | 'max',
): number => {
  const tops = columnTops(boxes);
  const vals = [0, 1, 2, 3].map(
    (k) => tops[dz < 0 ? k : dz > 0 ? 12 + k : dx > 0 ? k * 4 + 3 : k * 4]!,
  );
  return (pick === 'min' ? Math.min(...vals) : Math.max(...vals)) / 16;
};

export const stepRise = (
  grid: StructureGrid,
  descriptors: readonly BlockDescriptor[],
  states: readonly PhysicsState[],
  [cx, cy, cz]: readonly [number, number, number],
  nx: number,
  nz: number,
  dy: 0 | 1,
): number => {
  const [dx, dz] = [nx - cx, nz - cz];
  const support = cellCollisionBoxes(grid, descriptors, states, cx, cy - 1, cz);
  const leave = cy - 1 + (support.length > 0 ? edgeHeight(support, dx, dz, 'max') : 1);
  const targetY = cy + dy - 1;
  const target = cellCollisionBoxes(grid, descriptors, states, nx, targetY, nz);
  const enter = targetY + (target.length > 0 ? edgeHeight(target, -dx, -dz, 'min') : 1);
  return enter - leave;
};
