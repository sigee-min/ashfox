import type { WorldCompiledLane } from '../contract';
import { distToPolyline2d } from '../landUse';
import { gridCellIndex, type VillageTerrainEnv } from './contract';

type LanePoint = WorldCompiledLane['points'][number];
type LaneSegment = readonly [LanePoint, LanePoint];

type SampleBounds = [minX: number, maxX: number, minZ: number, maxZ: number];

interface RepaveCell {
  readonly bounds: SampleBounds;
  readonly samples: Map<number, Set<number>>;
  readonly segments: LaneSegment[];
}

const addPair = (pairs: Map<number, Set<number>>, first: number, second: number): boolean => {
  const values = pairs.get(first);
  if (!values) {
    pairs.set(first, new Set([second]));
    return true;
  }
  if (values.has(second)) return false;
  values.add(second);
  return true;
};

const addRepaveSample = (
  cells: Map<number, RepaveCell>,
  idx: number,
  x: number,
  z: number,
): void => {
  let cell = cells.get(idx);
  if (!cell) {
    cell = { bounds: [x, x, z, z], samples: new Map(), segments: [] };
    cells.set(idx, cell);
  }
  // Distinct samples in one raster cell can have different coverage.
  if (!addPair(cell.samples, x, z)) return;
  const bounds = cell.bounds;
  bounds[0] = Math.min(bounds[0], x);
  bounds[1] = Math.max(bounds[1], x);
  bounds[2] = Math.min(bounds[2], z);
  bounds[3] = Math.max(bounds[3], z);
};

const collectRepaveCells = (
  points: readonly LanePoint[],
  reach: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): Map<number, RepaveCell> => {
  const cells = new Map<number, RepaveCell>();
  for (const [px, , pz] of points) {
    for (let dz = -reach; dz <= reach; dz += env.cellSize) {
      for (let dx = -reach; dx <= reach; dx += env.cellSize) {
        const idx = gridCellIndex(env, px + dx, pz + dz);
        if (buildingsMask[idx] || env.roadMask[idx]! < 0.9 || env.roadSurface[idx] === surface) {
          continue;
        }
        addRepaveSample(cells, idx, px + dx, pz + dz);
      }
    }
  }
  return cells;
};

const intervalGap = (minA: number, maxA: number, minB: number, maxB: number): number =>
  Math.max(0, minA - maxB, minB - maxA);

const spanReachesSamples = (
  [[ax, , az], [bx, , bz]]: LaneSegment,
  [minX, maxX, minZ, maxZ]: SampleBounds,
  radius: number,
): boolean => {
  const gapX = intervalGap(minX, maxX, Math.min(ax, bx), Math.max(ax, bx));
  const gapZ = intervalGap(minZ, maxZ, Math.min(az, bz), Math.max(az, bz));
  // First reject by the distance between the two bounding boxes. This also rejects
  // corner misses where one raster cell contains many distinct vertex-relative samples.
  if (Math.hypot(gapX, gapZ) > radius) return false;
  const dx = bx - ax;
  const dz = bz - az;
  const midX = (minX + maxX) * 0.5;
  const midZ = (minZ + maxZ) * 0.5;
  const extent = ((maxX - minX) * Math.abs(dz) + (maxZ - minZ) * Math.abs(dx)) * 0.5;
  // A diagonal span's normal gives a tighter lower bound inside its axis-aligned box.
  return Math.abs((midX - ax) * dz - (midZ - az) * dx) <= extent + radius * Math.hypot(dx, dz);
};

const indexRepaveSpan = (
  span: LaneSegment,
  segment: LaneSegment,
  radius: number,
  env: VillageTerrainEnv,
  cells: ReadonlyMap<number, RepaveCell>,
): void => {
  const [[ax, , az], [bx, , bz]] = span;
  const first = gridCellIndex(env, Math.min(ax, bx) - radius, Math.min(az, bz) - radius);
  const last = gridCellIndex(env, Math.max(ax, bx) + radius, Math.max(az, bz) + radius);
  const minX = first % env.gridSize;
  const maxX = last % env.gridSize;
  for (let row = first - minX; row <= last - maxX; row += env.gridSize) {
    for (let x = minX; x <= maxX; x += 1) {
      const cell = cells.get(row + x);
      if (!cell || cell.segments.at(-1) === segment) continue;
      if (spanReachesSamples(span, cell.bounds, radius)) cell.segments.push(segment);
    }
  }
};

const indexRepaveSegment = (
  segment: LaneSegment,
  halfWidth: number,
  env: VillageTerrainEnv,
  cells: ReadonlyMap<number, RepaveCell>,
): void => {
  const [[ax, , az], [bx, , bz]] = segment;
  const vx = bx - ax;
  const vz = bz - az;
  // Visit local raster bounds along long diagonals. Test coverage against the unsplit segment.
  const stride = Math.max(env.cellSize, halfWidth);
  const parts = Math.max(1, Math.ceil(Math.max(Math.abs(vx), Math.abs(vz)) / stride));
  const scale = Math.max(halfWidth, Math.abs(ax), Math.abs(az), Math.abs(bx), Math.abs(bz));
  // Pad the broad phase for rounding in interpolation and grid conversion.
  const radius = halfWidth + 8 * Number.EPSILON * scale;
  let start = segment[0];
  for (let part = 1; part <= parts; part += 1) {
    const t = part / parts;
    const end: LanePoint = [ax + vx * t, 0, az + vz * t];
    indexRepaveSpan([start, end], segment, radius, env, cells);
    start = end;
  }
};

const repaveCellIsCovered = (cell: RepaveCell, halfWidth: number): boolean => {
  // Rounding can collapse positions with different coverage into one raster cell.
  // Keep the cell if any original sample lies within reach of a local segment.
  for (const [x, zs] of cell.samples) {
    for (const z of zs) {
      for (const segment of cell.segments) {
        if (distToPolyline2d(x, z, segment) <= halfWidth) return true;
      }
    }
  }
  return false;
};

const lanePointId = (
  pointIds: Map<number, Map<number, number>>,
  [x, , z]: LanePoint,
  index: number,
): number => {
  let idsByZ = pointIds.get(x);
  if (!idsByZ) {
    idsByZ = new Map();
    pointIds.set(x, idsByZ);
  }
  const id = idsByZ.get(z);
  if (id !== undefined) return id;
  idsByZ.set(z, index);
  return index;
};

export const repaveLane = (
  lane: WorldCompiledLane,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const { points } = lane;
  if (points.length === 0) return;
  const halfWidth = lane.width * 0.5;
  const cells = collectRepaveCells(points, Math.ceil(halfWidth), surface, env, buildingsMask);
  if (cells.size === 0) return;
  const pointIds = new Map<number, Map<number, number>>();
  const seenSegments = new Map<number, Set<number>>();
  for (let i = Math.min(1, points.length - 1); i < points.length; i += 1) {
    const start = Math.max(0, i - 1);
    const a = points[start]!;
    const b = points[i]!;
    // Retain endpoint order because the distance projection uses the original start.
    if (!addPair(seenSegments, lanePointId(pointIds, a, start), lanePointId(pointIds, b, i))) {
      continue;
    }
    indexRepaveSegment([a, b], halfWidth, env, cells);
  }
  for (const [idx, cell] of cells) {
    if (repaveCellIsCovered(cell, halfWidth)) env.roadSurface[idx] = surface;
  }
};
