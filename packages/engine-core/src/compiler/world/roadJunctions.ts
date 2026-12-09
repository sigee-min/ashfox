import { gridWorldCoord, sampleGridBilinear } from './noise';
import type { Xz } from './roadWaypoints';
import { WorldSpatialBins } from './spatialBins';
import { worldGridIndex } from './walkability';

const JUNCTION_MIN_BIN_SPAN_M = 8;
const SPATIAL_QUERY_EPS_M = 1e-6;

interface RoadPath2d {
  readonly pts2d: readonly Xz[];
  readonly width: number;
  readonly grade: boolean;
}

interface JunctionPt {
  readonly x: number;
  readonly z: number;
  readonly rad: number;
}

interface JunctionSample {
  readonly pathIndex: number;
  readonly width: number;
  readonly x: number;
  readonly z: number;
}

const addRoadSamplesToBins = (
  bins: WorldSpatialBins<JunctionSample>,
  path: RoadPath2d,
  pathIndex: number,
): void => {
  const reach = path.width * 0.85 + SPATIAL_QUERY_EPS_M;
  for (let i = 2; i < path.pts2d.length - 2; i += 2) {
    const pt = path.pts2d[i]!;
    bins.add(
      {
        minX: pt[0] - reach,
        maxX: pt[0] + reach,
        minZ: pt[1] - reach,
        maxZ: pt[1] + reach,
      },
      { pathIndex, width: path.width, x: pt[0], z: pt[1] },
    );
  }
};

const collectPartnerPaths = (
  bins: WorldSpatialBins<JunctionSample>,
  path: RoadPath2d,
  pathIndex: number,
): readonly number[] => {
  const queryPad = path.width * 0.85 + SPATIAL_QUERY_EPS_M;
  const partners = new Set<number>();
  for (let ia = 2; ia < path.pts2d.length - 2; ia += 2) {
    const pa = path.pts2d[ia]!;
    const candidates = bins.queryRadius(pa[0], pa[1], queryPad);
    for (const pb of candidates) {
      if (pb.pathIndex <= pathIndex || partners.has(pb.pathIndex)) continue;
      const hitDist = Math.max(path.width, pb.width) * 0.85;
      if (Math.hypot(pa[0] - pb.x, pa[1] - pb.z) <= hitDist) {
        partners.add(pb.pathIndex);
      }
    }
  }
  return [...partners].sort((a, b) => a - b);
};

const appendPairJunctions = (pathA: RoadPath2d, pathB: RoadPath2d, joints: JunctionPt[]): void => {
  const rad = Math.max(pathA.width, pathB.width);
  const hitDist = rad * 0.85;
  const queryPad = hitDist + SPATIAL_QUERY_EPS_M;
  const bBins = new WorldSpatialBins<Xz>(Math.max(JUNCTION_MIN_BIN_SPAN_M, hitDist));
  for (let ib = 2; ib < pathB.pts2d.length - 2; ib += 2) {
    const pb = pathB.pts2d[ib]!;
    bBins.addPoint(pb[0], pb[1], pb);
  }
  for (let ia = 2; ia < pathA.pts2d.length - 2; ia += 2) {
    const pa = pathA.pts2d[ia]!;
    const candidates = bBins.queryRadius(pa[0], pa[1], queryPad);
    for (const pb of candidates) {
      if (Math.hypot(pa[0] - pb[0], pa[1] - pb[1]) > hitDist) continue;
      const hit: JunctionPt = { x: (pa[0] + pb[0]) * 0.5, z: (pa[1] + pb[1]) * 0.5, rad };
      if (
        !joints.some((k) => Math.hypot(k.x - hit.x, k.z - hit.z) < Math.max(8, k.rad + rad + 6))
      ) {
        joints.push(hit);
      }
      break;
    }
  }
};

const collectJunctionPoints = (paths: readonly RoadPath2d[]): readonly JunctionPt[] => {
  let gradedCount = 0;
  for (const path of paths) {
    if (path.grade && path.pts2d.length > 4) gradedCount += 1;
  }
  if (gradedCount < 2) return [];

  const bins = new WorldSpatialBins<JunctionSample>(JUNCTION_MIN_BIN_SPAN_M);
  for (let j = 1; j < paths.length; j += 1) {
    const path = paths[j]!;
    if (path.grade && path.pts2d.length > 4) addRoadSamplesToBins(bins, path, j);
  }

  const joints: JunctionPt[] = [];
  for (let i = 0; i < paths.length - 1; i += 1) {
    const path = paths[i]!;
    if (!path.grade || path.pts2d.length <= 4) continue;
    const partners = collectPartnerPaths(bins, path, i);
    for (const j of partners) {
      appendPairJunctions(path, paths[j]!, joints);
    }
  }
  return joints;
};

const stampPlateauDisk = (
  jt: JunctionPt,
  heights: Float32Array,
  waterLevel: Float32Array,
  riverMask: Float32Array,
  floodFloor: Float32Array | undefined,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
): void => {
  const cIdx = worldGridIndex({ gridSize, size, cellSize }, jt.x, jt.z);
  if (
    riverMask[cIdx]! >= 0.15 ||
    waterLevel[cIdx]! > heights[cIdx]! + 0.05 ||
    heights[cIdx]! <= seaLevel
  ) {
    return;
  }
  const jy = Math.max(
    floodFloor?.[cIdx] ?? seaLevel + 0.88,
    sampleGridBilinear(heights, gridSize, size, jt.x, jt.z),
  );
  const half = size * 0.5;
  const rc = Math.ceil(jt.rad / cellSize);
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((jt.x + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((jt.z + half) / cellSize)));
  for (let gz = Math.max(0, cz - rc); gz <= Math.min(gridSize - 1, cz + rc); gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    for (let gx = Math.max(0, cx - rc); gx <= Math.min(gridSize - 1, cx + rc); gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      if (Math.hypot(wx - jt.x, wz - jt.z) > jt.rad) continue;
      const idx = gz * gridSize + gx;
      if (riverMask[idx]! >= 0.15 || waterLevel[idx]! > heights[idx]! + 0.05 || lockedPads[idx]) {
        continue;
      }
      heights[idx] = jy;
      lockedPads[idx] = 1;
    }
  }
};

/** Flattens & locks horizontal plateaus at non-ferry road-road intersections before vertical grading. */
export const lockJunctionPlateaus = (
  paths: readonly RoadPath2d[],
  heights: Float32Array,
  waterLevel: Float32Array,
  riverMask: Float32Array,
  floodFloor: Float32Array | undefined,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
): void => {
  const joints = collectJunctionPoints(paths);
  for (const jt of joints) {
    stampPlateauDisk(
      jt,
      heights,
      waterLevel,
      riverMask,
      floodFloor,
      lockedPads,
      gridSize,
      size,
      cellSize,
      seaLevel,
    );
  }
};
