import type { CubeFaceDirection } from '../../../model/scene';
import { describeBlockState } from '../tiles/blocks';
import type { StructureGrid } from '../contract';
import { SUBVOXEL_UNITS_PER_BLOCK, type SubVoxelBoxIR } from './contract';
import { rotatedBoxBounds16 } from './zoneRect';

const U = SUBVOXEL_UNITS_PER_BLOCK;
const EPS = 1e-6;
const FLUSH_EPS = 1e-4;

interface InteriorOcclusionCtx {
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
  readonly faceNeighbors: FaceNeighborLookup;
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

type Axis = 0 | 1 | 2;
type FaceNeighborLookup = (
  axis: Axis,
  front: boolean,
  at: number,
  u: number,
  v: number,
) => readonly SubVoxelBoxIR[];

const BOX_FACE: Readonly<Record<CubeFaceDirection, readonly [Axis, Axis, Axis, boolean]>> = {
  east: [0, 2, 1, true],
  west: [0, 2, 1, false],
  up: [1, 0, 2, true],
  down: [1, 0, 2, false],
  south: [2, 0, 1, true],
  north: [2, 0, 1, false],
};

const faceCellKey = (axis: Axis, front: boolean, at: number, u: number, v: number): string =>
  `${axis}:${front}:${Math.round(at / FLUSH_EPS)}:${u}:${v}`;

export const indexOpaqueBoxFaces = (boxes: readonly SubVoxelBoxIR[]): FaceNeighborLookup => {
  const index = new Map<string, SubVoxelBoxIR[]>();
  const faces = Object.values(BOX_FACE);
  const empty: readonly SubVoxelBoxIR[] = [];
  for (const box of boxes) {
    if (box.layer !== 'opaque' || Math.abs(box.rotation_y_deg ?? 0) > 0.01) continue;
    for (const [axis, uAxis, vAxis, front] of faces) {
      indexBoxFace(index, box, axis, uAxis, vAxis, front);
    }
  }
  return (axis, front, at, u, v) =>
    index.get(faceCellKey(axis, front, at, Math.floor(u / U), Math.floor(v / U))) ?? empty;
};

const indexBoxFace = (
  index: Map<string, SubVoxelBoxIR[]>,
  box: SubVoxelBoxIR,
  axis: Axis,
  uAxis: Axis,
  vAxis: Axis,
  front: boolean,
): void => {
  const at = front ? box.from_16[axis] : box.to_16[axis];
  // Conservative cell bounds preserve the exact EPS-tolerant containment test
  // even for fractional edges at tile boundaries.
  const u0 = Math.floor((box.from_16[uAxis] - EPS) / U);
  const u1 = Math.floor((box.to_16[uAxis] + EPS) / U);
  const v0 = Math.floor((box.from_16[vAxis] - EPS) / U);
  const v1 = Math.floor((box.to_16[vAxis] + EPS) / U);
  for (let v = v0; v <= v1; v += 1) {
    for (let u = u0; u <= u1; u += 1) {
      const key = faceCellKey(axis, front, at, u, v);
      const boxes = index.get(key);
      if (boxes) boxes.push(box);
      else index.set(key, [box]);
    }
  }
};

const isBoxCoveringSubQuad = (
  ctx: RoomMeshCtx,
  box: SubVoxelBoxIR,
  dir: CubeFaceDirection,
  clampedToY: number,
  a0: number,
  a1: number,
  b0: number,
  b1: number,
): boolean => {
  if (box.layer !== 'opaque') return false;
  const [axis, uAxis, vAxis, front] = BOX_FACE[dir];
  const at = front ? (axis === 1 ? clampedToY : box.to_16[axis]) : box.from_16[axis];
  if (front && axis === 1 && at >= ctx.maxY * U) return false;
  // Mesh emission splits each subquad at the U-sized tile boundaries, so
  // its lower in-plane corner identifies the single cell to query.
  return ctx
    .faceNeighbors(axis, front, at, a0, b0)
    .some(
      (other) =>
        other !== box &&
        (front ? other.from_16[axis] <= at : other.to_16[axis] >= at) &&
        other.from_16[uAxis] <= a0 + EPS &&
        other.to_16[uAxis] >= a1 - EPS &&
        other.from_16[vAxis] <= b0 + EPS &&
        other.to_16[vAxis] >= b1 - EPS,
    );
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
  if (isBoxCoveringSubQuad(ctx, box, dir, clampedToY, a0, a1, b0, b1)) return true;
  const midU = (a0 + a1) * 0.5;
  const midV = (b0 + b1) * 0.5;
  if (dir === 'up' || dir === 'down') {
    return isVerticalSubQuadOccluded(ctx.occ, box, dir, ctx.floorY, clampedToY, midU, midV);
  }
  const axis = dir === 'north' || dir === 'south' ? 2 : 0;
  const posSide = dir === 'south' || dir === 'east';
  const pos16 = posSide ? box.to_16[axis] : box.from_16[axis];
  const snap = Math.round(pos16 / U);
  if (Math.abs(pos16 - snap * U) > FLUSH_EPS) return false;
  const nb = snap + (posSide ? 0 : -1);
  const uCell = Math.floor(midU / U);
  const yCell = Math.floor(midV / U);
  return isSolidOpaqueVoxel(ctx.occ, axis === 2 ? uCell : nb, yCell, axis === 2 ? nb : uCell);
};
