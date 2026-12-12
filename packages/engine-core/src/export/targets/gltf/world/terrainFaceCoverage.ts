import { TERRAIN_SKIRT_INSET } from './worldBorder';
import type { TerrainMeshBuffers } from './worldBuffer';
import { bitColOffset, type ChunkVoxelVolume } from './worldChunkVolume';

/** -X, +X, -Z, +Z. */
export const TERRAIN_SIDES = [0, 1, 2, 3] as const;
export type TerrainSide = (typeof TERRAIN_SIDES)[number];

export interface EdgeColumn {
  /** Consecutive lower/upper endpoints of solid bands and outward wall bands, in metres. */
  readonly solid: readonly number[];
  readonly wall: readonly number[];
}

const GRID_EPSILON = 1e-6;

export const opaqueAt = (vol: ChunkVoxelVolume, column: number, y: number): boolean =>
  y >= 0 && y < vol.height && ((vol.opaqueBits[column + (y >>> 5)]! >>> (y & 31)) & 1) !== 0;

const popcount = (value: number): number => {
  const pairs = value - ((value >>> 1) & 0x55555555);
  const nibbles = (pairs & 0x33333333) + ((pairs >>> 2) & 0x33333333);
  return Math.imul((nibbles + (nibbles >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
};

/** Count exposed units directly from occupancy, independently of slice masks and greedy merging. */
const countColumnFaces = (
  vol: ChunkVoxelVolume,
  x: number,
  z: number,
  includeDown: boolean,
): number => {
  const bits = vol.opaqueBits;
  const col = bitColOffset(vol, x + 1, z + 1);
  const stride = vol.wordsY;
  const row = vol.stride * stride;
  let count = 0;
  for (let i = 0; i < stride; i += 1) {
    const off = col + i;
    const word = bits[off]!;
    if (word === 0) continue;
    count += popcount(word & ~bits[off - stride]!);
    count += popcount(word & ~bits[off + stride]!);
    count += popcount(word & ~bits[off - row]!);
    count += popcount(word & ~bits[off + row]!);
    count += popcount(word & ~((word >>> 1) | ((i + 1 < stride ? bits[off + 1]! : 0) << 31)));
    if (includeDown) {
      count += popcount(word & ~((word << 1) | ((i > 0 ? bits[off - 1]! : 0) >>> 31)));
    }
  }
  return count;
};

const countExpectedFaces = (vol: ChunkVoxelVolume, includeDown: boolean): number => {
  let count = 0;
  for (let z = 0; z < vol.n; z += 1) {
    for (let x = 0; x < vol.n; x += 1) count += countColumnFaces(vol, x, z, includeDown);
  }
  return count;
};

const toGrid = (metric: number, origin: number, step: number, limit: number): number => {
  const units = (metric - origin) / step;
  const exact = Math.round(units);
  return exact >= 0 && exact <= limit && Math.abs(units - exact) < GRID_EPSILON ? exact : -1;
};

const QUAD_ORDER = [0, 1, 2, 0, 2, 3] as const;

// Recover the original plane only for a parallel, inward-offset lateral quad.
const insetFacing = (vol: ChunkVoxelVolume, positions: readonly number[], p: number): number => {
  for (const axis of [0, 2] as const) {
    const origin = axis === 0 ? vol.originX : vol.originZ;
    const fixed = positions[p + axis]!;
    const distance = fixed - origin;
    const remaining = vol.n * vol.stepM - distance;
    const positive = remaining < distance;
    const inset = positive ? remaining : distance;
    if (!(inset > 0 && inset <= TERRAIN_SKIRT_INSET + GRID_EPSILON)) continue;
    if ([3, 6, 9].every((i) => positions[p + i + axis] === fixed))
      return axis * 2 + Number(positive);
  }
  return -1;
};

const readQuad = (
  vol: ChunkVoxelVolume,
  mesh: TerrainMeshBuffers,
  offset: number,
  points: Int32Array,
  inset: number,
): boolean => {
  const axis = inset >> 1;
  const plane = inset % 2 === 1 ? vol.n : 0;
  const base = (offset / 6) * 4;
  const first = mesh.indices[offset]! - base;
  if (first !== 0 && first !== 1) return false;
  for (let i = 0; i < 6; i += 1) {
    if (mesh.indices[offset + i] !== base + ((first + QUAD_ORDER[i]!) & 3)) return false;
  }
  for (let i = 0; i < 12; i += 3) {
    const p = base * 3 + i;
    const x = axis === 0 ? plane : toGrid(mesh.positions[p]!, vol.originX, vol.stepM, vol.n);
    const y = toGrid(mesh.positions[p + 1]!, vol.minY, vol.stepY, vol.height);
    const z = axis === 2 ? plane : toGrid(mesh.positions[p + 2]!, vol.originZ, vol.stepM, vol.n);
    if (x < 0 || y < 0 || z < 0) return false;
    points[i] = x;
    points[i + 1] = y;
    points[i + 2] = z;
  }
  return true;
};

const quadArea = (points: Int32Array, axis: number): number => {
  const u = (axis + 1) % 3;
  const v = (axis + 2) % 3;
  const bu = points[3 + u]! - points[u]!;
  const bv = points[3 + v]! - points[v]!;
  const du = points[9 + u]! - points[u]!;
  const dv = points[9 + v]! - points[v]!;
  if (bv === 0 && du === 0) return bu * dv;
  if (bu === 0 && dv === 0) return -bv * du;
  return 0;
};

/** Determine face direction from the indexed corners, independent of the normal attribute. */
const quadFacing = (points: Int32Array): number => {
  let axis = -1;
  for (let i = 0; i < 3; i += 1) {
    const a = points[i]!;
    const b = points[3 + i]!;
    const c = points[6 + i]!;
    const d = points[9 + i]!;
    if (c !== b + d - a) return -1;
    if (a === b && a === d) axis = i;
  }
  if (axis < 0) return -1;
  const area = quadArea(points, axis);
  return area === 0 ? -1 : axis * 2 + Number(area > 0);
};

interface FaceCoverage {
  skirtQuads: number;
  readonly units: Uint8Array;
  count: number;
}

const FACE_NORMALS = [
  [-1, 0, 0],
  [1, 0, 0],
  [0, -1, 0],
  [0, 1, 0],
  [0, 0, -1],
  [0, 0, 1],
] as const;

const recordFaceColumn = (
  vol: ChunkVoxelVolume,
  coverage: FaceCoverage,
  x: number,
  z: number,
  y0: number,
  y1: number,
  facing: number,
  skirt: boolean,
): boolean => {
  const [dx, dy, dz] = FACE_NORMALS[facing]!;
  const bit = 1 << facing;
  const solidColumn = bitColOffset(vol, x + 1, z + 1);
  const neighborColumn = bitColOffset(vol, x + 1 + dx, z + 1 + dz);
  const index = (z * vol.n + x) * vol.height;
  for (let y = y0; y < y1; y += 1) {
    const seen = coverage.units[index + y]!;
    if (
      (seen & bit) !== 0 ||
      !opaqueAt(vol, solidColumn, y) ||
      opaqueAt(vol, neighborColumn, y + dy) !== skirt
    ) {
      return false;
    }
    coverage.units[index + y] = seen | bit;
    if (!skirt) coverage.count += 1;
  }
  return true;
};

const recordFace = (
  vol: ChunkVoxelVolume,
  coverage: FaceCoverage,
  points: Int32Array,
  facing: number,
  skirt: boolean,
): boolean => {
  const axis = facing >>> 1;
  const [dx, dy, dz] = FACE_NORMALS[facing]!;
  const x0 = Math.min(points[0]!, points[6]!) - Math.max(0, dx);
  const y0 = Math.min(points[1]!, points[7]!) - Math.max(0, dy);
  const z0 = Math.min(points[2]!, points[8]!) - Math.max(0, dz);
  const x1 = axis === 0 ? x0 + 1 : Math.max(points[0]!, points[6]!);
  const y1 = axis === 1 ? y0 + 1 : Math.max(points[1]!, points[7]!);
  const z1 = axis === 2 ? z0 + 1 : Math.max(points[2]!, points[8]!);
  if (x0 < 0 || y0 < 0 || z0 < 0 || x1 > vol.n || y1 > vol.height || z1 > vol.n) return false;
  for (let z = z0; z < z1; z += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (!recordFaceColumn(vol, coverage, x, z, y0, y1, facing, skirt)) return false;
    }
  }
  return true;
};

const recordQuad = (
  vol: ChunkVoxelVolume,
  mesh: TerrainMeshBuffers,
  offset: number,
  points: Int32Array,
  coverage: FaceCoverage,
  includeDown: boolean,
): boolean => {
  let inset = -1;
  if (!readQuad(vol, mesh, offset, points, inset)) {
    inset = insetFacing(vol, mesh.positions, offset * 2);
    if (inset < 0 || !readQuad(vol, mesh, offset, points, inset)) return false;
  }
  const facing = quadFacing(points);
  if (facing < 0 || (!includeDown && facing === 2)) return false;
  if (inset >= 0 && facing !== inset) return false;
  if (inset >= 0) coverage.skirtQuads++;
  return recordFace(vol, coverage, points, facing, inset >= 0);
};

const collectFaceCoverage = (
  vol: ChunkVoxelVolume,
  mesh: TerrainMeshBuffers,
  coverage: FaceCoverage,
  includeDown: boolean,
): boolean => {
  if (mesh.indices.length % 6 !== 0 || mesh.positions.length !== mesh.indices.length * 2) {
    return false;
  }
  const points = new Int32Array(12);
  for (let offset = 0; offset < mesh.indices.length; offset += 6) {
    if (!recordQuad(vol, mesh, offset, points, coverage, includeDown)) return false;
  }
  return true;
};

const collectEdgeColumn = (
  vol: ChunkVoxelVolume,
  covered: Uint8Array,
  x: number,
  z: number,
  bit: number,
): EdgeColumn => {
  const solid: number[] = [];
  const wall: number[] = [];
  const index = (z * vol.n + x) * vol.height;
  const column = bitColOffset(vol, x + 1, z + 1);
  for (let y = 0; y < vol.height; y += 1) {
    const height = vol.minY + y * vol.stepY;
    if (opaqueAt(vol, column, y) !== (solid.length % 2 === 1)) solid.push(height);
    if (((covered[index + y]! & bit) !== 0) !== (wall.length % 2 === 1)) wall.push(height);
  }
  const top = vol.minY + vol.height * vol.stepY;
  if (solid.length % 2 === 1) solid.push(top);
  if (wall.length % 2 === 1) wall.push(top);
  return { solid, wall };
};

const collectEdge = (
  vol: ChunkVoxelVolume,
  covered: Uint8Array,
  side: TerrainSide,
): readonly EdgeColumn[] => {
  const fixed = side % 2 === 1 ? vol.n - 1 : 0;
  const alongZ = side < 2;
  const bit = 1 << (alongZ ? side : side + 2);
  return Array.from({ length: vol.n }, (_, along) =>
    collectEdgeColumn(vol, covered, alongZ ? fixed : along, alongZ ? along : fixed, bit),
  );
};

/** Verify the emitted greedy index/position stream and summarize its outer wall coverage. */
export const collectTerrainFaceCoverage = (
  vol: ChunkVoxelVolume,
  mesh: TerrainMeshBuffers,
  includeDown: boolean,
): {
  readonly missingFaces: number;
  readonly skirtQuads: number;
  readonly invalidMesh: boolean;
  readonly edges: readonly (readonly EdgeColumn[])[];
} => {
  const coverage = { skirtQuads: 0, units: new Uint8Array(vol.n * vol.n * vol.height), count: 0 };
  const valid = collectFaceCoverage(vol, mesh, coverage, includeDown);
  const edges = TERRAIN_SIDES.map((side) => collectEdge(vol, coverage.units, side));
  return {
    skirtQuads: coverage.skirtQuads,
    missingFaces: countExpectedFaces(vol, includeDown) - coverage.count,
    invalidMesh: !valid,
    edges,
  };
};
