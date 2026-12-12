import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldRimBottom } from './worldBorder';
import type { ChunkColumnScratch } from './worldColumns';
import { columnLayerBounds, columnSolidIntervals } from './worldRisers';
import { isBuriedInsideBuildingFootprint } from './worldSkyLight';
import type { TerrainMeshBuffers } from './worldBuffer';
import type { ChunkVoxelVolume } from './worldChunkVolume';
import {
  collectTerrainFaceCoverage,
  TERRAIN_SIDES,
  type EdgeColumn,
  type TerrainSide,
} from './terrainFaceCoverage';

interface TerrainSeal {
  readonly missingFaces: number;
  readonly skirtQuads: number;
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

/** Verify the emitted greedy index/position stream before decoration adds non-voxel geometry. */
export const collectTerrainSeal = (
  vol: ChunkVoxelVolume,
  mesh: TerrainMeshBuffers,
  includeDown: boolean,
  product: WorldProduct,
  columns: ChunkColumnScratch,
): TerrainSeal => {
  const { missingFaces, invalidMesh, edges, skirtQuads } = collectTerrainFaceCoverage(
    vol,
    mesh,
    includeDown,
  );
  return {
    missingFaces,
    skirtQuads,
    invalidMesh,
    openRim: TERRAIN_SIDES.some((side) => !rimSideSeals(product, columns, vol, side, edges[side]!)),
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
  side: TerrainSide,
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
