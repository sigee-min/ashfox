import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldRimBottom } from './worldBorder';
import type { ChunkColumnScratch } from './worldColumns';
import { columnLayerBounds, columnSolidIntervals } from './worldRisers';
import { isBuriedInsideBuildingFootprint } from './worldSkyLight';
import type { TerrainMeshBuffers } from './worldBuffer';
import { bitColOffset, type ChunkVoxelVolume } from './worldChunkVolume';

type Side = 0 | 1 | 2 | 3;

interface EdgeColumn {
  /** Consecutive lower/upper endpoints of solid bands and outward wall bands, in metres. */
  readonly solid: readonly number[];
  readonly wall: readonly number[];
}

interface TerrainSeal {
  readonly missingFaces: number;
  readonly invalidMesh: boolean;
  readonly openRim: boolean;
  readonly step: number;
  readonly baseY: number;
  readonly terrainFloorY: number;
  /** -X, +X, -Z, +Z; columns run in increasing Z or X, respectively. */
  readonly edges: readonly (readonly EdgeColumn[])[];
}

export type ChunkTerrainSeal = readonly [TerrainSeal, TerrainSeal, TerrainSeal];

interface TerrainSeamGapSpan {
  readonly lodA: 0 | 1 | 2;
  readonly lodB: 0 | 1 | 2;
  readonly u0: number;
  readonly u1: number;
  readonly y0: number;
  readonly y1: number;
}

const EPSILON = 1e-6;

const opaqueAt = (vol: ChunkVoxelVolume, column: number, y: number): boolean =>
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
  return exact >= 0 && exact <= limit && Math.abs(units - exact) < EPSILON ? exact : -1;
};

const QUAD_ORDER = [0, 1, 2, 0, 2, 3] as const;

const readQuad = (
  vol: ChunkVoxelVolume,
  mesh: TerrainMeshBuffers,
  offset: number,
  points: Int32Array,
): boolean => {
  const base = (offset / 6) * 4;
  const first = mesh.indices[offset]! - base;
  if (first !== 0 && first !== 1) return false;
  for (let i = 0; i < 6; i += 1) {
    if (mesh.indices[offset + i] !== base + ((first + QUAD_ORDER[i]!) & 3)) return false;
  }
  for (let i = 0; i < 12; i += 3) {
    const p = base * 3 + i;
    const x = toGrid(mesh.positions[p]!, vol.originX, vol.stepM, vol.n);
    const y = toGrid(mesh.positions[p + 1]!, vol.minY, vol.stepY, vol.height);
    const z = toGrid(mesh.positions[p + 2]!, vol.originZ, vol.stepM, vol.n);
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
      opaqueAt(vol, neighborColumn, y + dy)
    ) {
      return false;
    }
    coverage.units[index + y] = seen | bit;
    coverage.count += 1;
  }
  return true;
};

const recordFace = (
  vol: ChunkVoxelVolume,
  coverage: FaceCoverage,
  points: Int32Array,
  facing: number,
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
      if (!recordFaceColumn(vol, coverage, x, z, y0, y1, facing)) return false;
    }
  }
  return true;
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
    if (!readQuad(vol, mesh, offset, points)) return false;
    const facing = quadFacing(points);
    if (facing < 0 || (!includeDown && facing === 2)) return false;
    if (!recordFace(vol, coverage, points, facing)) return false;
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
  side: Side,
): readonly EdgeColumn[] => {
  const fixed = side % 2 === 1 ? vol.n - 1 : 0;
  const alongZ = side < 2;
  const bit = 1 << (alongZ ? side : side + 2);
  return Array.from({ length: vol.n }, (_, along) =>
    collectEdgeColumn(vol, covered, alongZ ? fixed : along, alongZ ? along : fixed, bit),
  );
};

/** Verify the emitted greedy index/position stream before decoration adds non-voxel geometry. */
export const collectTerrainSeal = (
  vol: ChunkVoxelVolume,
  mesh: TerrainMeshBuffers,
  includeDown: boolean,
  product: WorldProduct,
  columns: ChunkColumnScratch,
): TerrainSeal => {
  const coverage = { units: new Uint8Array(vol.n * vol.n * vol.height), count: 0 };
  const valid = collectFaceCoverage(vol, mesh, coverage, includeDown);
  const sides = [0, 1, 2, 3] as const;
  const edges = sides.map((side) => collectEdge(vol, coverage.units, side));
  return {
    missingFaces: countExpectedFaces(vol, includeDown) - coverage.count,
    invalidMesh: !valid,
    openRim: sides.some((side) => !rimSideSeals(product, columns, vol, side, edges[side]!)),
    step: vol.stepM,
    baseY: vol.minY,
    terrainFloorY: vol.terrainFloorY,
    edges,
  };
};

interface BandCursor {
  readonly endpoints: readonly number[];
  index: number;
}

const cursorAt = (cursor: BandCursor, y: number): boolean => {
  while ((cursor.endpoints[cursor.index] ?? Infinity) <= y) cursor.index += 1;
  return cursor.index % 2 === 1;
};

const rimColumnSeals = (
  product: WorldProduct,
  columns: ChunkColumnScratch,
  vol: ChunkVoxelVolume,
  x: number,
  z: number,
  column: EdgeColumn,
): boolean => {
  const top = Math.round(columns.heights[z * vol.n + x]!);
  const wx = vol.originX + (x + 0.5) * vol.stepM;
  const wz = vol.originZ + (z + 0.5) * vol.stepM;
  if (isBuriedInsideBuildingFootprint(product, wx, wz, top)) return true;
  const bottom = worldRimBottom(product.heightfield, top);
  const wall = { endpoints: column.wall, index: 0 };
  for (const iv of columnSolidIntervals(product, wx, wz, top, bottom, vol.stepM)) {
    const [from, to] = columnLayerBounds(iv, vol.minY, vol.stepY, false);
    // Terrain below the volume floor meets the intentionally unmeshed exterior mantle.
    const first = Math.max(0, from);
    if (first >= to) continue;
    const lo = vol.minY + first * vol.stepY;
    const hi = vol.minY + to * vol.stepY;
    if (!cursorAt(wall, lo) || wall.endpoints[wall.index]! < hi - EPSILON) return false;
  }
  return true;
};

const rimSideSeals = (
  product: WorldProduct,
  columns: ChunkColumnScratch,
  vol: ChunkVoxelVolume,
  side: Side,
  edge: readonly EdgeColumn[],
): boolean => {
  const alongZ = side < 2;
  const positive = side % 2 === 1;
  const origin = alongZ ? vol.originX : vol.originZ;
  const fixed = origin + (positive ? vol.n * vol.stepM : 0);
  const half = product.heightfield.size * 0.5;
  if (Math.abs(fixed - (positive ? half : -half)) > EPSILON) return true;
  const i = positive ? vol.n - 1 : 0;
  return edge.every((column, u) => {
    const [x, z] = alongZ ? [i, u] : [u, i];
    return rimColumnSeals(product, columns, vol, x, z, column);
  });
};

const quantizeCoord = (value: number): number => Math.round(value * 64) / 64;

export const formatSeamGapRect = (span: TerrainSeamGapSpan): string =>
  `${quantizeCoord(span.u0)}..${quantizeCoord(span.u1)}:${quantizeCoord(span.y0)}..${quantizeCoord(span.y1)}`;

const appendGapBand = (gaps: [number, number][], lo: number, hi: number): void => {
  const previous = gaps[gaps.length - 1];
  if (previous && Math.abs(previous[1] - lo) < EPSILON) previous[1] = hi;
  else gaps.push([lo, hi]);
};

const nextFloorEvent = (y: number, floor: number): number => (y < floor ? floor : Infinity);

const edgeComparisonStart = (
  a: EdgeColumn,
  b: EdgeColumn,
  baseA: number,
  baseB: number,
): number => {
  const sharedBase = Math.max(baseA, baseB);
  // A bottom band that reaches the neighbour's bottom band is continuous substrate.
  // Its depth below the shallower volume's clip plane is outside the shared mesh domain.
  if (
    a.solid[0] === baseA &&
    b.solid[0] === baseB &&
    Math.min(a.solid[1]!, b.solid[1]!) > sharedBase
  ) {
    return sharedBase;
  }
  return Math.min(a.solid[0] ?? Infinity, b.solid[0] ?? Infinity);
};

const edgeColumnGapBands = (
  a: EdgeColumn,
  b: EdgeColumn,
  sealA: TerrainSeal,
  sealB: TerrainSeal,
): readonly (readonly [number, number])[] => {
  const solidA = { endpoints: a.solid, index: 0 };
  const solidB = { endpoints: b.solid, index: 0 };
  const wallA = { endpoints: a.wall, index: 0 };
  const wallB = { endpoints: b.wall, index: 0 };
  const gaps: [number, number][] = [];
  const floorA = Math.min(sealA.terrainFloorY, sealB.baseY);
  const floorB = Math.min(sealB.terrainFloorY, sealA.baseY);
  for (let y = edgeComparisonStart(a, b, sealA.baseY, sealB.baseY); y < Infinity;) {
    const openA = !cursorAt(solidA, y);
    const openB = !cursorAt(solidB, y);
    const closesA = cursorAt(wallA, y);
    const closesB = cursorAt(wallB, y);
    const next = Math.min(
      nextFloorEvent(y, floorA),
      nextFloorEvent(y, floorB),
      solidA.endpoints[solidA.index] ?? Infinity,
      solidB.endpoints[solidB.index] ?? Infinity,
      wallA.endpoints[wallA.index] ?? Infinity,
      wallB.endpoints[wallB.index] ?? Infinity,
    );
    const gapA = y >= floorA && !openA && openB && !closesA;
    const gapB = y >= floorB && !openB && openA && !closesB;
    if (gapA || gapB) appendGapBand(gaps, y, next);
    y = next;
  }
  return gaps;
};

interface MutableGapRect {
  readonly u0: number;
  u1: number;
  readonly y0: number;
  readonly y1: number;
}

const flushEndedGaps = (
  active: Map<string, MutableGapRect>,
  keep: ReadonlySet<string>,
  lodA: 0 | 1 | 2,
  lodB: 0 | 1 | 2,
  out: TerrainSeamGapSpan[],
): void => {
  for (const [key, rect] of active) {
    if (keep.has(key)) continue;
    out.push({ lodA, lodB, ...rect });
    active.delete(key);
  }
};

const mergeColumnGapBands = (
  bands: readonly (readonly [number, number])[],
  u0: number,
  u1: number,
  active: Map<string, MutableGapRect>,
  lodA: 0 | 1 | 2,
  lodB: 0 | 1 | 2,
  out: TerrainSeamGapSpan[],
): void => {
  const keep = new Set<string>();
  for (const [y0, y1] of bands) {
    const key = `${quantizeCoord(y0)}..${quantizeCoord(y1)}`;
    keep.add(key);
    const prev = active.get(key);
    if (prev && Math.abs(prev.u1 - u0) < EPSILON) {
      prev.u1 = u1;
      continue;
    }
    if (prev) out.push({ lodA, lodB, ...prev });
    active.set(key, { u0, u1, y0, y1 });
  }
  flushEndedGaps(active, keep, lodA, lodB, out);
};

const collectLodEdgeGaps = (
  a: TerrainSeal,
  b: TerrainSeal,
  side: 1 | 3,
  lodA: 0 | 1 | 2,
  lodB: 0 | 1 | 2,
  out: TerrainSeamGapSpan[],
): boolean => {
  const left = a.edges[side]!;
  const right = b.edges[side - 1]!;
  const active = new Map<string, MutableGapRect>();
  let [i, j] = [0, 0];
  while (i < left.length && j < right.length) {
    const u0 = Math.max(i * a.step, j * b.step);
    const u1 = Math.min((i + 1) * a.step, (j + 1) * b.step);
    const bands = edgeColumnGapBands(left[i]!, right[j]!, a, b);
    mergeColumnGapBands(bands, u0, u1, active, lodA, lodB, out);
    const endA = (i + 1) * a.step;
    const endB = (j + 1) * b.step;
    if (endA <= endB + EPSILON) i += 1;
    if (endB <= endA + EPSILON) j += 1;
  }
  flushEndedGaps(active, new Set(), lodA, lodB, out);
  return i === left.length && j === right.length;
};

const LOD_INDICES = [0, 1, 2] as const;

const compareSpans = (a: TerrainSeamGapSpan, b: TerrainSeamGapSpan): number =>
  a.lodA - b.lodA || a.lodB - b.lodB || a.u0 - b.u0 || a.u1 - b.u1 || a.y0 - b.y0 || a.y1 - b.y1;

/** Collect every uncovered seam span across all selectable adjacent chunk LOD pairs. */
export const collectTerrainSeamGaps = (
  a: ChunkTerrainSeal,
  b: ChunkTerrainSeal,
  side: 1 | 3,
): { readonly aligned: boolean; readonly spans: readonly TerrainSeamGapSpan[] } => {
  const spans: TerrainSeamGapSpan[] = [];
  let aligned = true;
  for (const lodA of LOD_INDICES) {
    for (const lodB of LOD_INDICES) {
      if (!collectLodEdgeGaps(a[lodA], b[lodB], side, lodA, lodB, spans)) aligned = false;
    }
  }
  spans.sort(compareSpans);
  return { aligned, spans };
};
