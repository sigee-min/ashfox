import { paintPaving } from './urbanCurb';
import type { WorldCompiledLane } from '../contract';
import { distToPolyline2d } from '../landUse';
import { gridCellIndex, type BuildingMask, type VillageTerrainEnv } from './contract';

type LanePoint = WorldCompiledLane['points'][number];
type LaneSegment = readonly [LanePoint, LanePoint];

type SamplePoint = readonly [x: number, z: number];
type SampleBounds = [minX: number, maxX: number, minZ: number, maxZ: number];
type SamplePairs = Map<number, Set<number>>;
type SampleTree =
  | { readonly point: SamplePoint }
  | { readonly bounds: SampleBounds; readonly children: readonly [SampleTree, SampleTree] };

interface RepaveRaster {
  readonly cells: Map<number, SampleTree>;
  readonly env: VillageTerrainEnv;
  readonly halfWidth: number;
  readonly surface: number;
}

const addPair = (pairs: SamplePairs, first: number, second: number): boolean => {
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
  cells: Map<number, SamplePairs>,
  idx: number,
  x: number,
  z: number,
): void => {
  let samples = cells.get(idx);
  if (!samples) {
    samples = new Map();
    cells.set(idx, samples);
  }
  // Distinct samples in one raster cell can have different coverage.
  addPair(samples, x, z);
};

const collectRepaveCells = (
  points: readonly LanePoint[],
  reach: number,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: BuildingMask,
): Map<number, SamplePairs> => {
  const cells = new Map<number, SamplePairs>();
  for (const [px, , pz] of points) {
    for (let dz = -reach; dz <= reach; dz += env.cellSize) {
      for (let dx = -reach; dx <= reach; dx += env.cellSize) {
        const idx = gridCellIndex(env, px + dx, pz + dz);
        if (
          buildingsMask[idx] ||
          env.roadMask[idx]! < 0.9 ||
          (env.roadSurface[idx] === surface &&
            !env.roadTiles?.[idx] &&
            env.curbProfile?.cells[idx] === undefined)
        ) {
          continue;
        }
        addRepaveSample(cells, idx, px + dx, pz + dz);
      }
    }
  }
  return cells;
};

const buildSampleTree = (byX: SamplePoint[], byZ: SamplePoint[]): SampleTree => {
  if (byX.length === 1) return { point: byX[0]! };
  const bounds: SampleBounds = [byX[0]![0], byX.at(-1)![0], byZ[0]![1], byZ.at(-1)![1]];
  // Split at the median of the wider axis and preserve both orders for the children.
  const splitX = bounds[1] - bounds[0] >= bounds[3] - bounds[2];
  const [along, across] = splitX ? [byX, byZ] : [byZ, byX];
  const middle = Math.floor(along.length / 2);
  const leftAlong = along.slice(0, middle);
  const rightAlong = along.slice(middle);
  const leftPoints = new Set(leftAlong);
  const leftAcross: SamplePoint[] = [];
  const rightAcross: SamplePoint[] = [];
  for (const point of across) {
    (leftPoints.has(point) ? leftAcross : rightAcross).push(point);
  }
  const left = splitX
    ? buildSampleTree(leftAlong, leftAcross)
    : buildSampleTree(leftAcross, leftAlong);
  const right = splitX
    ? buildSampleTree(rightAlong, rightAcross)
    : buildSampleTree(rightAcross, rightAlong);
  return { bounds, children: [left, right] };
};

const indexRepaveSamples = (pairs: SamplePairs): SampleTree => {
  const points: SamplePoint[] = [];
  for (const [x, zs] of pairs) {
    for (const z of zs) points.push([x, z]);
  }
  const byX = points.sort((a, b) => a[0] - b[0]);
  const byZ = [...points].sort((a, b) => a[1] - b[1]);
  return buildSampleTree(byX, byZ);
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

const spanCoversSample = (
  node: SampleTree,
  span: LaneSegment,
  segment: LaneSegment,
  radius: number,
  halfWidth: number,
): boolean => {
  if ('point' in node) {
    const [x, z] = node.point;
    return distToPolyline2d(x, z, segment) <= halfWidth;
  }
  if (!spanReachesSamples(span, node.bounds, radius)) return false;
  const [left, right] = node.children;
  return (
    spanCoversSample(left, span, segment, radius, halfWidth) ||
    spanCoversSample(right, span, segment, radius, halfWidth)
  );
};

const repaveSpan = (
  span: LaneSegment,
  segment: LaneSegment,
  radius: number,
  { env, cells, halfWidth, surface }: RepaveRaster,
): void => {
  const [[ax, , az], [bx, , bz]] = span;
  const first = gridCellIndex(env, Math.min(ax, bx) - radius, Math.min(az, bz) - radius);
  const last = gridCellIndex(env, Math.max(ax, bx) + radius, Math.max(az, bz) + radius);
  const minX = first % env.gridSize;
  const maxX = last % env.gridSize;
  for (let row = first - minX; row <= last - maxX; row += env.gridSize) {
    for (let x = minX; x <= maxX; x += 1) {
      const idx = row + x;
      const samples = cells.get(idx);
      if (!samples || !spanCoversSample(samples, span, segment, radius, halfWidth)) continue;
      paintPaving(env, idx, surface);
      cells.delete(idx);
    }
  }
};

const repaveSegment = (segment: LaneSegment, raster: RepaveRaster): void => {
  const { halfWidth, env, cells } = raster;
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
  for (let part = 1; part <= parts && cells.size > 0; part += 1) {
    const t = part / parts;
    const end: LanePoint = [ax + vx * t, 0, az + vz * t];
    repaveSpan([start, end], segment, radius, raster);
    start = end;
  }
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
  buildingsMask: BuildingMask,
): void => {
  const { points } = lane;
  if (points.length === 0) return;
  const halfWidth = lane.width * 0.5;
  const samplesByCell = collectRepaveCells(
    points,
    Math.ceil(halfWidth),
    surface,
    env,
    buildingsMask,
  );
  const cells = new Map<number, SampleTree>();
  for (const [idx, samples] of samplesByCell) cells.set(idx, indexRepaveSamples(samples));
  const raster = { cells, env, halfWidth, surface };
  const pointIds = new Map<number, Map<number, number>>();
  const seenSegments = new Map<number, Set<number>>();
  for (let i = Math.min(1, points.length - 1); i < points.length && cells.size > 0; i += 1) {
    const start = Math.max(0, i - 1);
    const a = points[start]!;
    const b = points[i]!;
    // Retain endpoint order because the distance projection uses the original start.
    if (!addPair(seenSegments, lanePointId(pointIds, a, start), lanePointId(pointIds, b, i))) {
      continue;
    }
    repaveSegment([a, b], raster);
  }
};
