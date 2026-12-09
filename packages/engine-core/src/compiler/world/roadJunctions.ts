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
  for (let i = 2; i < path.pts2d.length - 2; i += 2) {
    const pt = path.pts2d[i]!;
    bins.addPoint(pt[0], pt[1], { pathIndex, width: path.width, x: pt[0], z: pt[1] });
  }
};

const collectSampleJunctionHits = (
  pa: Xz,
  widthA: number,
  candidates: readonly JunctionSample[],
  hitsByOtherPath: Map<number, JunctionPt[]>,
): void => {
  let matchedPath = -1;
  for (const pb of candidates) {
    if (pb.pathIndex === matchedPath) continue;
    const rad = Math.max(widthA, pb.width);
    if (Math.hypot(pa[0] - pb.x, pa[1] - pb.z) > rad * 0.85) continue;
    matchedPath = pb.pathIndex;
    const hit: JunctionPt = { x: (pa[0] + pb.x) * 0.5, z: (pa[1] + pb.z) * 0.5, rad };
    const list = hitsByOtherPath.get(pb.pathIndex);
    if (list) list.push(hit);
    else hitsByOtherPath.set(pb.pathIndex, [hit]);
  }
};

const collectPathJunctionHits = (
  bins: WorldSpatialBins<JunctionSample>,
  path: RoadPath2d,
  queryPad: number,
): Map<number, JunctionPt[]> => {
  const hitsByOtherPath = new Map<number, JunctionPt[]>();
  for (let ia = 2; ia < path.pts2d.length - 2; ia += 2) {
    const pa = path.pts2d[ia]!;
    const candidates = bins.queryRadius(pa[0], pa[1], queryPad);
    if (candidates.length > 0) {
      collectSampleJunctionHits(pa, path.width, candidates, hitsByOtherPath);
    }
  }
  return hitsByOtherPath;
};

const appendUniqueJunctions = (candidates: readonly JunctionPt[], joints: JunctionPt[]): void => {
  for (const hit of candidates) {
    if (
      !joints.some((k) => Math.hypot(k.x - hit.x, k.z - hit.z) < Math.max(8, k.rad + hit.rad + 6))
    ) {
      joints.push(hit);
    }
  }
};

const appendOrderedJunctions = (
  hitsByPath: ReadonlyMap<number, ReadonlyMap<number, readonly JunctionPt[]>>,
  pathCount: number,
): readonly JunctionPt[] => {
  const joints: JunctionPt[] = [];
  for (let i = 0; i < pathCount; i += 1) {
    const hits = hitsByPath.get(i);
    if (!hits) continue;
    for (const j of [...hits.keys()].sort((a, b) => a - b)) {
      appendUniqueJunctions(hits.get(j)!, joints);
    }
  }
  return joints;
};

const collectJunctionPoints = (paths: readonly RoadPath2d[]): readonly JunctionPt[] => {
  let maxWidth = 0;
  let gradedCount = 0;
  for (const path of paths) {
    if (!path.grade || path.pts2d.length <= 4) continue;
    gradedCount += 1;
    if (path.width > maxWidth) maxWidth = path.width;
  }
  if (gradedCount < 2) return [];

  const maxHitDist = maxWidth * 0.85;
  const queryPad = maxHitDist + SPATIAL_QUERY_EPS_M;
  const bins = new WorldSpatialBins<JunctionSample>(Math.max(JUNCTION_MIN_BIN_SPAN_M, maxHitDist));
  const hitsByPath = new Map<number, Map<number, JunctionPt[]>>();

  for (let i = paths.length - 1; i >= 0; i -= 1) {
    const path = paths[i]!;
    if (!path.grade || path.pts2d.length <= 4) continue;
    const hits = collectPathJunctionHits(bins, path, queryPad);
    if (hits.size > 0) hitsByPath.set(i, hits);
    if (i > 0) addRoadSamplesToBins(bins, path, i);
  }
  return appendOrderedJunctions(hitsByPath, paths.length);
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
