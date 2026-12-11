import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldRimBottom } from './worldBorder';
import type { ChunkColumnScratch } from './worldColumns';
import { columnLayerBounds, columnSolidIntervals } from './worldRisers';
import { isBuriedInsideBuildingFootprint } from './worldSkyLight';
import type { TerrainMeshBuffers } from './worldBuffer';
import { bitColOffset, type ChunkVoxelVolume } from './worldChunkVolume';

type XYZ = readonly [number, number, number];
type Axis = 0 | 1 | 2;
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

const opaqueAt = (vol: ChunkVoxelVolume, x: number, y: number, z: number): boolean =>
  y >= 0 &&
  y < vol.height &&
  ((vol.opaqueBits[bitColOffset(vol, x + 1, z + 1) + (y >>> 5)]! >>> (y & 31)) & 1) !== 0;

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

interface IndexedFace {
  readonly axis: Axis;
  readonly direction: -1 | 1;
  readonly min: XYZ;
  readonly max: XYZ;
}

const AXES: readonly Axis[] = [0, 1, 2];

const toGrid = (metric: number, origin: number, step: number): number => {
  const units = (metric - origin) / step;
  const exact = Math.round(units);
  return Math.abs(units - exact) < EPSILON ? exact : NaN;
};

const gridPoint = (vol: ChunkVoxelVolume, pos: readonly number[], vertex: number): XYZ => [
  toGrid(pos[vertex * 3]!, vol.originX, vol.stepM),
  toGrid(pos[vertex * 3 + 1]!, vol.minY, vol.stepY),
  toGrid(pos[vertex * 3 + 2]!, vol.originZ, vol.stepM),
];

const QUAD_INDICES = [
  [0, 1, 2, 0, 2, 3],
  [1, 2, 3, 1, 3, 0],
] as const;

const inGrid = (vol: ChunkVoxelVolume, p: XYZ): boolean =>
  p[0] >= 0 && p[0] <= vol.n && p[1] >= 0 && p[1] <= vol.height && p[2] >= 0 && p[2] <= vol.n;

const indexedFace = (
  vol: ChunkVoxelVolume,
  mesh: TerrainMeshBuffers,
  offset: number,
): IndexedFace | undefined => {
  const base = (offset / 6) * 4;
  const pattern = QUAD_INDICES.find((order) =>
    order.every((vertex, i) => mesh.indices[offset + i] === base + vertex),
  );
  if (!pattern) return undefined;
  const [a, b, c, d] = [0, 1, 2, 3].map((i) => gridPoint(vol, mesh.positions, base + i));
  if (!a || !b || !c || !d) return undefined;
  if (![a, b, c, d].every((p) => inGrid(vol, p))) return undefined;
  const axis = AXES.find((i) => a[i] === b[i] && a[i] === d[i]);
  if (axis === undefined) return undefined;
  const u = AXES[(axis + 1) % 3]!;
  const v = AXES[(axis + 2) % 3]!;
  // Require a grid-aligned rectangle with no crossed edges before deriving its winding.
  if (!AXES.every((i) => c[i] === b[i] + d[i] - a[i])) return undefined;
  const bu = b[u] - a[u];
  const bv = b[v] - a[v];
  const du = d[u] - a[u];
  const dv = d[v] - a[v];
  const axisAligned =
    (bu !== 0 && bv === 0 && du === 0 && dv !== 0) ||
    (bu === 0 && bv !== 0 && du !== 0 && dv === 0);
  if (!axisAligned) return undefined;
  const area = bu * dv - bv * du;
  return {
    axis,
    direction: area > 0 ? 1 : -1,
    min: [Math.min(a[0], c[0]), Math.min(a[1], c[1]), Math.min(a[2], c[2])],
    max: [Math.max(a[0], c[0]), Math.max(a[1], c[1]), Math.max(a[2], c[2])],
  };
};

interface FaceCoverage {
  readonly units: Uint8Array;
  count: number;
}

const recordFaceCell = (
  vol: ChunkVoxelVolume,
  coverage: FaceCoverage,
  face: IndexedFace,
  x: number,
  y: number,
  z: number,
): boolean => {
  const nx = x + (face.axis === 0 ? face.direction : 0);
  const ny = y + (face.axis === 1 ? face.direction : 0);
  const nz = z + (face.axis === 2 ? face.direction : 0);
  if (!opaqueAt(vol, x, y, z) || opaqueAt(vol, nx, ny, nz)) return false;
  const index = (z * vol.n + x) * vol.height + y;
  const bit = 1 << (face.axis * 2 + Number(face.direction > 0));
  if ((coverage.units[index]! & bit) !== 0) return false;
  coverage.units[index] = coverage.units[index]! | bit;
  coverage.count += 1;
  return true;
};

const recordFace = (vol: ChunkVoxelVolume, coverage: FaceCoverage, face: IndexedFace): boolean => {
  const { axis, direction, min, max } = face;
  const lo = [...min];
  const hi = [...max];
  if (direction > 0) lo[axis] = lo[axis]! - 1;
  hi[axis] = lo[axis]! + 1;
  if (lo[axis]! < 0 || hi[axis]! > (axis === 1 ? vol.height : vol.n)) return false;
  for (let z = lo[2]!; z < hi[2]!; z += 1) {
    for (let x = lo[0]!; x < hi[0]!; x += 1) {
      for (let y = lo[1]!; y < hi[1]!; y += 1) {
        if (!recordFaceCell(vol, coverage, face, x, y, z)) return false;
      }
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
  for (let offset = 0; offset < mesh.indices.length; offset += 6) {
    const face = indexedFace(vol, mesh, offset);
    if (!face || (!includeDown && face.axis === 1 && face.direction < 0)) return false;
    if (!recordFace(vol, coverage, face)) return false;
  }
  return true;
};

const bands = (vol: ChunkVoxelVolume, present: (y: number) => boolean): readonly number[] => {
  const result: number[] = [];
  let active = false;
  for (let y = 0; y < vol.height; y += 1) {
    const next = present(y);
    if (next !== active) result.push(vol.minY + y * vol.stepY);
    active = next;
  }
  if (active) result.push(vol.minY + vol.height * vol.stepY);
  return result;
};

const collectEdge = (
  vol: ChunkVoxelVolume,
  covered: Uint8Array,
  side: Side,
): readonly EdgeColumn[] => {
  const positive = side % 2 === 1;
  const alongZ = side < 2;
  const fixed = positive ? vol.n - 1 : 0;
  const bit = 1 << (alongZ ? side : side + 2);
  return Array.from({ length: vol.n }, (_, along) => {
    const [x, z] = alongZ ? [fixed, along] : [along, fixed];
    const index = (z * vol.n + x) * vol.height;
    return {
      solid: bands(vol, (y) => opaqueAt(vol, x, y, z)),
      wall: bands(vol, (y) => (covered[index + y]! & bit) !== 0),
    };
  });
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
