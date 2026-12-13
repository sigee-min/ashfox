import { gridWorldCoord, sampleGridBilinear } from './noise';
import type { Xz } from './roadWaypoints';
import { WorldReachTieredBins, WorldSpatialBins, type WorldXzBounds } from './spatialBins';
import { worldGridIndex } from './walkability';
import { floodFloorAt } from './waterSurface';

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

const isGradedRoad = (path: RoadPath2d): boolean => path.grade && path.pts2d.length > 4;

const junctionReach = (width: number): number => width * 0.85;

/** Every graded sample lands in one bin of a reach-sized tier: O(samples) insertion for any width. */
const indexRoadSamples = (paths: readonly RoadPath2d[]): WorldReachTieredBins<JunctionSample> => {
  const index = new WorldReachTieredBins<JunctionSample>(JUNCTION_MIN_BIN_SPAN_M);
  for (let j = 0; j < paths.length; j += 1) {
    const path = paths[j]!;
    if (!isGradedRoad(path)) continue;
    const reach = junctionReach(path.width);
    for (let i = 2; i < path.pts2d.length - 2; i += 2) {
      const pt = path.pts2d[i]!;
      index.add(pt[0], pt[1], reach, { pathIndex: j, width: path.width, x: pt[0], z: pt[1] });
    }
  }
  return index;
};

/** Groups a path's samples by tier bin so each occupied bin queries its neighbourhood once. */
const groupSamplesByBin = (path: RoadPath2d, span: number): Map<string, Xz[]> => {
  const groups = new Map<string, Xz[]>();
  for (let i = 2; i < path.pts2d.length - 2; i += 2) {
    const pt = path.pts2d[i]!;
    const key = `${Math.floor(pt[0] / span)},${Math.floor(pt[1] / span)}`;
    const group = groups.get(key);
    if (group) group.push(pt);
    else groups.set(key, [pt]);
  }
  return groups;
};

const groupQueryBounds = (group: readonly Xz[], pad: number): WorldXzBounds => {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const pt of group) {
    minX = Math.min(minX, pt[0]);
    maxX = Math.max(maxX, pt[0]);
    minZ = Math.min(minZ, pt[1]);
    maxZ = Math.max(maxZ, pt[1]);
  }
  return { minX: minX - pad, maxX: maxX + pad, minZ: minZ - pad, maxZ: maxZ + pad };
};

const collectGroupPartners = (
  partners: Map<number, Set<number>>,
  index: WorldReachTieredBins<JunctionSample>,
  span: number,
  group: readonly Xz[],
  pathIndex: number,
  width: number,
): void => {
  const bounds = groupQueryBounds(group, span + SPATIAL_QUERY_EPS_M);
  for (const pb of index.queryTier(span, bounds)) {
    if (pb.pathIndex === pathIndex) continue;
    const lo = Math.min(pathIndex, pb.pathIndex);
    const hi = Math.max(pathIndex, pb.pathIndex);
    let set = partners.get(lo);
    if (set?.has(hi)) continue;
    const hitDist = junctionReach(Math.max(width, pb.width));
    if (!group.some((pa) => Math.hypot(pa[0] - pb.x, pa[1] - pb.z) <= hitDist)) continue;
    if (!set) {
      set = new Set();
      partners.set(lo, set);
    }
    set.add(hi);
  }
};

/**
 * Finds unordered path pairs with any sample pair within max(width) * 0.85. A pair is discovered
 * from its narrower (or equal) tier side: that path queries every tier at least as wide as its
 * own, and each tier span bounds both reaches, so a padded neighbourhood is exact and bounded.
 */
const collectPartnerPaths = (
  paths: readonly RoadPath2d[],
  index: WorldReachTieredBins<JunctionSample>,
): ReadonlyMap<number, ReadonlySet<number>> => {
  const partners = new Map<number, Set<number>>();
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i]!;
    if (!isGradedRoad(path)) continue;
    for (const span of index.spansFrom(junctionReach(path.width))) {
      for (const group of groupSamplesByBin(path, span).values()) {
        collectGroupPartners(partners, index, span, group, i, path.width);
      }
    }
  }
  return partners;
};

const appendPairJunctions = (pathA: RoadPath2d, pathB: RoadPath2d, joints: JunctionPt[]): void => {
  const rad = Math.max(pathA.width, pathB.width);
  const hitDist = junctionReach(rad);
  const queryPad = hitDist + SPATIAL_QUERY_EPS_M;
  const bBins = new WorldSpatialBins<Xz>(Math.max(JUNCTION_MIN_BIN_SPAN_M, hitDist));
  for (let ib = 2; ib < pathB.pts2d.length - 2; ib += 2) {
    const pb = pathB.pts2d[ib]!;
    bBins.addPoint(pb[0], pb[1], pb);
  }
  for (let ia = 2; ia < pathA.pts2d.length - 2; ia += 2) {
    const pa = pathA.pts2d[ia]!;
    // Legacy order: the first B sample (by index) within reach wins for this A sample.
    const pb = bBins.findFirst(
      {
        minX: pa[0] - queryPad,
        maxX: pa[0] + queryPad,
        minZ: pa[1] - queryPad,
        maxZ: pa[1] + queryPad,
      },
      (b) => Math.hypot(pa[0] - b[0], pa[1] - b[1]) <= hitDist,
    );
    if (!pb) continue;
    const hit: JunctionPt = { x: (pa[0] + pb[0]) * 0.5, z: (pa[1] + pb[1]) * 0.5, rad };
    if (!joints.some((k) => Math.hypot(k.x - hit.x, k.z - hit.z) < Math.max(8, k.rad + rad + 6))) {
      joints.push(hit);
    }
  }
};

const collectJunctionPoints = (paths: readonly RoadPath2d[]): readonly JunctionPt[] => {
  let gradedCount = 0;
  for (const path of paths) {
    if (isGradedRoad(path)) gradedCount += 1;
  }
  if (gradedCount < 2) return [];

  const partners = collectPartnerPaths(paths, indexRoadSamples(paths));
  const joints: JunctionPt[] = [];
  for (const i of [...partners.keys()].sort((a, b) => a - b)) {
    for (const j of [...partners.get(i)!].sort((a, b) => a - b)) {
      appendPairJunctions(paths[i]!, paths[j]!, joints);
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
    floodFloorAt(floodFloor, cIdx, seaLevel),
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
