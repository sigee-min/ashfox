import type { CubeFaceDirection } from '../../../model/scene';
import { describeBlockState } from '../tiles/blocks';
import type { StructureGrid } from '../contract';
import { SUBVOXEL_UNITS_PER_BLOCK, type SubVoxelBoxIR } from './contract';
import { rotatedBoxBounds16 } from './zoneRect';

const U = SUBVOXEL_UNITS_PER_BLOCK;
const EPS = 1e-6;
const FLUSH_EPS = 1e-4;

export interface InteriorOcclusionCtx {
  readonly grid: StructureGrid;
  readonly isOpaque: Uint8Array;
  readonly maxY: number;
}

export interface RoomMeshCtx {
  readonly occ: InteriorOcclusionCtx;
  readonly hw: number;
  readonly hd: number;
  readonly maxY: number;
  readonly floorY: number;
  readonly partitions: readonly SubVoxelBoxIR[];
}

export const buildInteriorOcclusionCtx = (
  grid: StructureGrid,
  maxY: number,
): InteriorOcclusionCtx => {
  const isOpaque = new Uint8Array(grid.states.length);
  for (let i = 1; i < grid.states.length; i += 1) {
    if (describeBlockState(grid.states[i]!).solidOpaque) isOpaque[i] = 1;
  }
  return { grid, isOpaque, maxY };
};

const isSolidOpaqueVoxel = (
  occ: InteriorOcclusionCtx,
  x: number,
  y: number,
  z: number,
): boolean => {
  const [w, _h, d] = occ.grid.size;
  if (x < 0 || x >= w || y < 0 || y >= occ.maxY || z < 0 || z >= d) return false;
  const idx = (y * d + z) * w + x;
  const v = occ.grid.voxels[idx]!;
  return v > 0 && occ.grid.customTags[idx] === null && occ.isOpaque[v] === 1;
};

export const isRotatedDownOccluded = (
  occ: InteriorOcclusionCtx,
  box: SubVoxelBoxIR,
  floorY: number,
): boolean => {
  if (box.from_16[1] > floorY + FLUSH_EPS || box.from_16[1] < floorY - 1.5) return false;
  const yb = Math.floor((floorY - 0.5) / U);
  const [rx0, rz0, rx1, rz1] = rotatedBoxBounds16(box);
  const x0 = Math.floor((rx0 + EPS) / U);
  const x1 = Math.floor((rx1 - EPS) / U);
  const z0 = Math.floor((rz0 + EPS) / U);
  const z1 = Math.floor((rz1 - EPS) / U);
  for (let z = z0; z <= z1; z += 1) {
    for (let x = x0; x <= x1; x += 1) {
      if (!isSolidOpaqueVoxel(occ, x, yb, z)) return false;
    }
  }
  return x1 >= x0 && z1 >= z0;
};

const partitionCoversSubQuad = (
  other: SubVoxelBoxIR,
  axis: 0 | 2,
  uAxis: 0 | 2,
  posSide: boolean,
  pos16: number,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): boolean => {
  const otherFace = posSide ? other.from_16[axis] : other.to_16[axis];
  if (Math.abs(otherFace - pos16) > FLUSH_EPS) return false;
  return (
    other.from_16[uAxis] <= a0 + FLUSH_EPS &&
    other.to_16[uAxis] >= a1 - FLUSH_EPS &&
    other.from_16[1] <= b0 + FLUSH_EPS &&
    other.to_16[1] >= b1 - FLUSH_EPS
  );
};

const isPartitionCoveringSubQuad = (
  box: SubVoxelBoxIR,
  dir: CubeFaceDirection,
  pos16: number,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
  partitions: readonly SubVoxelBoxIR[],
): boolean => {
  if (box.layer !== 'opaque' || partitions.length === 0) return false;
  const axis: 0 | 2 = dir === 'north' || dir === 'south' ? 2 : 0;
  const uAxis: 0 | 2 = axis === 2 ? 0 : 2;
  const posSide = dir === 'south' || dir === 'east';
  for (const other of partitions) {
    if (
      other !== box &&
      partitionCoversSubQuad(other, axis, uAxis, posSide, pos16, a0, a1, b0, b1)
    ) {
      return true;
    }
  }
  return false;
};

const isVerticalSubQuadOccluded = (
  occ: InteriorOcclusionCtx,
  box: SubVoxelBoxIR,
  dir: 'up' | 'down',
  floorY: number,
  clampedToY: number,
  midX: number,
  midZ: number,
): boolean => {
  const bx = Math.floor(midX / U);
  const bz = Math.floor(midZ / U);
  if (dir === 'down') {
    if (box.from_16[1] <= floorY + FLUSH_EPS && box.from_16[1] >= floorY - 1.5) {
      return isSolidOpaqueVoxel(occ, bx, Math.floor((floorY - 0.5) / U), bz);
    }
    const snap = Math.round(box.from_16[1] / U);
    if (Math.abs(box.from_16[1] - snap * U) > FLUSH_EPS) return false;
    return isSolidOpaqueVoxel(occ, bx, snap - 1, bz);
  }
  if (clampedToY <= floorY + FLUSH_EPS) return false;
  const snap = Math.round(clampedToY / U);
  if (Math.abs(clampedToY - snap * U) > FLUSH_EPS) return false;
  return isSolidOpaqueVoxel(occ, bx, snap, bz);
};

export const isSubQuadOccluded = (
  ctx: RoomMeshCtx,
  box: SubVoxelBoxIR,
  dir: CubeFaceDirection,
  clampedToY: number,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): boolean => {
  const midU = (a0 + a1) * 0.5;
  const midV = (b0 + b1) * 0.5;
  if (dir === 'up' || dir === 'down') {
    return isVerticalSubQuadOccluded(ctx.occ, box, dir, ctx.floorY, clampedToY, midU, midV);
  }
  const axis = dir === 'north' || dir === 'south' ? 2 : 0;
  const posSide = dir === 'south' || dir === 'east';
  const pos16 = posSide ? box.to_16[axis] : box.from_16[axis];
  if (isPartitionCoveringSubQuad(box, dir, pos16, a0, a1, b0, b1, ctx.partitions)) return true;
  const snap = Math.round(pos16 / U);
  if (Math.abs(pos16 - snap * U) > FLUSH_EPS) return false;
  const nb = snap + (posSide ? 0 : -1);
  const uCell = Math.floor(midU / U);
  const yCell = Math.floor(midV / U);
  return isSolidOpaqueVoxel(ctx.occ, axis === 2 ? uCell : nb, yCell, axis === 2 ? nb : uCell);
};
