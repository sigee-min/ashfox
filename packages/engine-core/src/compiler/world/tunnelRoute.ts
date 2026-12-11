import type { WorldCaveSegment, WorldCompiledCave } from './contract';
import { sampleGridBilinear } from './noise';
import { WorldReachTieredBins } from './spatialBins';

export interface TunnelShortcutEdge {
  readonly name: string;
  readonly p0: readonly [number, number];
  readonly p1: readonly [number, number];
  readonly spine2d: readonly (readonly [number, number])[];
  readonly spine3d: readonly (readonly [number, number, number])[];
  readonly portalRadius: number;
  readonly lengthM: number;
}

const polylineDistAndCost = (
  pts: readonly (readonly [number, number])[],
  heights: Float32Array,
  gridSize: number,
  size: number,
  maxSlope: number,
): number => {
  let total = 0;
  let prevH = sampleGridBilinear(heights, gridSize, size, pts[0]![0], pts[0]![1]);
  for (let i = 1; i < pts.length; i += 1) {
    const dx = pts[i]![0] - pts[i - 1]![0];
    const dz = pts[i]![1] - pts[i - 1]![1];
    const ds = Math.hypot(dx, dz);
    const h = sampleGridBilinear(heights, gridSize, size, pts[i]![0], pts[i]![1]);
    const slope = ds > 1e-4 ? Math.abs(h - prevH) / ds : 0;
    const slopePen = slope > maxSlope ? (slope - maxSlope) * 40 : slope * 1.4;
    total += ds * (1 + slopePen);
    prevH = h;
  }
  return total;
};

/** Extracts bidirectional portal shortcut edges for `connect_roads = true` through-tunnels. */
export const buildCaveTunnelShortcuts = (
  caves: readonly WorldCompiledCave[],
): readonly TunnelShortcutEdge[] => {
  const out: TunnelShortcutEdge[] = [];
  for (const c of caves) {
    if (!c.connectRoads || !c.exit) continue;
    const mainSegs = c.segments.filter((s) => !s.branchId);
    if (mainSegs.length < 2) continue;
    let lengthM = 0;
    for (let i = 1; i < mainSegs.length; i += 1) {
      const a = mainSegs[i - 1]!.center;
      const b = mainSegs[i]!.center;
      lengthM += Math.hypot(b[0] - a[0], b[2] - a[2]);
    }
    out.push({
      name: c.name,
      p0: [c.entrance[0], c.entrance[2]],
      p1: [c.exit[0], c.exit[2]],
      spine2d: mainSegs.map((s) => [s.center[0], s.center[2]] as const),
      spine3d: mainSegs.map((s) => [s.center[0], s.floorY, s.center[2]] as const),
      portalRadius: c.radius,
      lengthM,
    });
  }
  return out;
};

/** Returns interpolated tunnel floor Y if `(wx, wz)` lies inside a road through-tunnel corridor. */
export const sampleTunnelElevAt = (
  tunnels: readonly TunnelShortcutEdge[] | undefined,
  wx: number,
  wz: number,
): number | null => {
  if (!tunnels?.length) return null;
  for (const t of tunnels) {
    const rad = t.portalRadius + 2.5;
    let bestD = Infinity;
    let bestY = 0;
    for (const p of t.spine3d) {
      const d = Math.hypot(wx - p[0], wz - p[2]);
      if (d < bestD) {
        bestD = d;
        bestY = p[1];
      }
    }
    if (bestD <= rad) return bestY;
  }
  return null;
};

const isInsideSpineHalfPlanes = (
  wx: number,
  wz: number,
  p0: readonly [number, number],
  next0: readonly [number, number],
  p1: readonly [number, number],
  prev1: readonly [number, number],
  margin = 0.5,
): boolean => {
  const d0x = next0[0] - p0[0];
  const d0z = next0[1] - p0[1];
  const l0 = Math.hypot(d0x, d0z) || 1;
  if (((wx - p0[0]) * d0x + (wz - p0[1]) * d0z) / l0 <= margin) return false;
  const d1x = prev1[0] - p1[0];
  const d1z = prev1[1] - p1[1];
  const l1 = Math.hypot(d1x, d1z) || 1;
  return ((wx - p1[0]) * d1x + (wz - p1[1]) * d1z) / l1 > margin;
};

/** True strictly under tunnel roof (past portal thresholds) so road stamping keeps overburden rock. */
export const isInsideTunnelOverburden = (
  tunnels: readonly TunnelShortcutEdge[] | undefined,
  wx: number,
  wz: number,
): boolean => {
  if (!tunnels?.length) return false;
  for (const t of tunnels) {
    if (t.spine2d.length < 2) continue;
    if (
      !isInsideSpineHalfPlanes(
        wx,
        wz,
        t.p0,
        t.spine2d[1]!,
        t.p1,
        t.spine2d[t.spine2d.length - 2]!,
        0.5,
      )
    ) {
      continue;
    }
    if (t.spine2d.some((p) => Math.hypot(wx - p[0], wz - p[1]) <= t.portalRadius + 2.5)) {
      return true;
    }
  }
  return false;
};

type RoadTunnelFloorSampler = (wx: number, wz: number) => number | null;

type Xz = readonly [number, number];

interface RoadTunnelSpine {
  readonly order: number;
  readonly reach: number;
  readonly first: Xz;
  readonly second: Xz;
  readonly last: Xz;
  readonly prevLast: Xz;
}

interface RoadTunnelSample {
  readonly spine: RoadTunnelSpine;
  readonly segment: WorldCaveSegment;
}

const centerXz = (s: WorldCaveSegment): Xz => [s.center[0], s.center[2]];

const buildRoadTunnelIndex = (
  caves: readonly WorldCompiledCave[],
): WorldReachTieredBins<RoadTunnelSample> => {
  const bins = new WorldReachTieredBins<RoadTunnelSample>(16);
  for (const [order, c] of caves.entries()) {
    if (!c.connectRoads || !c.exit) continue;
    const mainSegs = c.segments.filter((s) => !s.branchId);
    if (mainSegs.length < 2) continue;
    const spine: RoadTunnelSpine = {
      order,
      reach: c.radius + 2.5,
      first: centerXz(mainSegs[0]!),
      second: centerXz(mainSegs[1]!),
      last: centerXz(mainSegs[mainSegs.length - 1]!),
      prevLast: centerXz(mainSegs[mainSegs.length - 2]!),
    };
    for (const segment of mainSegs) {
      const [x, , z] = segment.center;
      bins.add(x, z, spine.reach, { spine, segment });
    }
  }
  return bins;
};

const isInsideRoadTunnel = (spine: RoadTunnelSpine, wx: number, wz: number): boolean =>
  isInsideSpineHalfPlanes(wx, wz, spine.first, spine.second, spine.last, spine.prevLast, 0);

const sampleTunnelIndex = (
  bins: WorldReachTieredBins<RoadTunnelSample>,
  spans: readonly number[],
  wx: number,
  wz: number,
): number | null => {
  let bestOrder = Infinity;
  let bestD = Infinity;
  let bestY: number | null = null;
  for (const span of spans) {
    const candidates = bins.queryTier(span, {
      minX: wx - span,
      maxX: wx + span,
      minZ: wz - span,
      maxZ: wz + span,
    });
    for (const { spine, segment } of candidates) {
      if (spine.order > bestOrder) continue;
      const [x, , z] = segment.center;
      const d = Math.hypot(wx - x, wz - z);
      if (!(d <= spine.reach) || (spine.order === bestOrder && d >= bestD)) continue;
      if (!isInsideRoadTunnel(spine, wx, wz)) continue;
      // Cave precedence is authored order, not nearest cave. Within a cave the
      // tier's stable insertion order preserves the first sample on a distance tie.
      bestOrder = spine.order;
      bestD = d;
      bestY = segment.floorY;
    }
  }
  return bestY;
};

const ROAD_TUNNEL_SAMPLERS = new WeakMap<readonly WorldCompiledCave[], RoadTunnelFloorSampler>();

/** Compiles the immutable main-spine query once per cave inventory. */
export const getRoadTunnelFloorSampler = (
  caves: readonly WorldCompiledCave[],
): RoadTunnelFloorSampler => {
  const cached = ROAD_TUNNEL_SAMPLERS.get(caves);
  if (cached) return cached;
  const bins = buildRoadTunnelIndex(caves);
  const spans = bins.spansFrom(0);
  const sample: RoadTunnelFloorSampler = (wx, wz) => sampleTunnelIndex(bins, spans, wx, wz);
  ROAD_TUNNEL_SAMPLERS.set(caves, sample);
  return sample;
};

/** Samples compiled cave floor Y across `connectRoads` through-tunnels. */
export const sampleRoadTunnelFloorAt = (
  caves: readonly WorldCompiledCave[],
  wx: number,
  wz: number,
): number | null => getRoadTunnelFloorSampler(caves)(wx, wz);

interface TunnelCandidate {
  readonly inLeg: [number, number][];
  readonly spine: readonly (readonly [number, number])[];
  readonly outLeg: [number, number][];
  readonly cost: number;
}

const evalTunnelDirection = (
  start: readonly [number, number],
  goal: readonly [number, number],
  t: TunnelShortcutEdge,
  rev: boolean,
  directDist: number,
  runLeg: (a: readonly [number, number], b: readonly [number, number]) => [number, number][],
  heights: Float32Array,
  gridSize: number,
  size: number,
  maxSlope: number,
): TunnelCandidate | null => {
  const inP = rev ? t.p1 : t.p0;
  const outP = rev ? t.p0 : t.p1;
  const detour =
    Math.hypot(inP[0] - start[0], inP[1] - start[1]) +
    Math.hypot(goal[0] - outP[0], goal[1] - outP[1]);
  if (detour > directDist * 1.45 + 48) return null;
  const inLeg = runLeg(start, inP);
  const outLeg = runLeg(outP, goal);
  const cost =
    polylineDistAndCost(inLeg, heights, gridSize, size, maxSlope) +
    t.lengthM * 0.55 +
    polylineDistAndCost(outLeg, heights, gridSize, size, maxSlope);
  return { inLeg, spine: rev ? [...t.spine2d].reverse() : t.spine2d, outLeg, cost };
};

export const tryPickTunnelShortcut = (
  start: readonly [number, number],
  goal: readonly [number, number],
  directRaw: readonly (readonly [number, number])[],
  tunnels: readonly TunnelShortcutEdge[] | undefined,
  runLeg: (a: readonly [number, number], b: readonly [number, number]) => [number, number][],
  heights: Float32Array,
  gridSize: number,
  size: number,
  maxSlope: number,
): {
  readonly inLeg: [number, number][];
  readonly spine: readonly (readonly [number, number])[];
  readonly outLeg: [number, number][];
} | null => {
  if (!tunnels?.length) return null;
  let bestCost = polylineDistAndCost(directRaw, heights, gridSize, size, maxSlope) * 0.92;
  const directDist = Math.hypot(goal[0] - start[0], goal[1] - start[1]);
  let bestChoice: TunnelCandidate | null = null;
  for (const t of tunnels) {
    for (const rev of [false, true]) {
      const cand = evalTunnelDirection(
        start,
        goal,
        t,
        rev,
        directDist,
        runLeg,
        heights,
        gridSize,
        size,
        maxSlope,
      );
      if (cand && cand.cost < bestCost) {
        bestCost = cand.cost;
        bestChoice = cand;
      }
    }
  }
  return bestChoice;
};
