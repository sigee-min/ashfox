import type { WorldCaveSegment, WorldCompiledCave, WorldCompiledRoad } from './contract';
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
  if (!pts.length) return Infinity;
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

const shortcuts = new WeakMap<readonly WorldCompiledCave[], readonly TunnelShortcutEdge[]>();

// Keep the original segments for exact distance and floor queries on compiled spines.
const spineSegments = new WeakMap<TunnelShortcutEdge['spine3d'], readonly WorldCaveSegment[]>();

/** Extracts bidirectional portal shortcut edges for `connect_roads = true` through-tunnels. */
export const buildCaveTunnelShortcuts = (
  caves: readonly WorldCompiledCave[],
): readonly TunnelShortcutEdge[] => {
  const cached = shortcuts.get(caves);
  if (cached) return cached;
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
    const spine3d = mainSegs.map((s) => [s.center[0], s.floorY, s.center[2]] as const);
    spineSegments.set(spine3d, mainSegs);
    out.push({
      name: c.name,
      p0: [c.entrance[0], c.entrance[2]],
      p1: [c.exit[0], c.exit[2]],
      spine2d: mainSegs.map((s) => [s.center[0], s.center[2]] as const),
      spine3d,
      portalRadius: c.radius,
      lengthM,
    });
  }
  shortcuts.set(caves, out);
  return out;
};

/** Returns interpolated tunnel floor Y if `(wx, wz)` lies inside a road through-tunnel corridor. */
export const sampleTunnelElevAt = (
  tunnels: readonly TunnelShortcutEdge[] | undefined,
  wx: number,
  wz: number,
): number | null => {
  return tunnels?.length ? tunnelSampler(tunnels)(wx, wz, 'route') : null;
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
  return !!tunnels?.length && tunnelSampler(tunnels)(wx, wz, 'grade') !== null;
};

type TunnelQuery = 'route' | 'grade' | 'floor';
type RoadTunnelFloorSampler = (wx: number, wz: number) => number | null;
type TunnelSampler = (wx: number, wz: number, query: TunnelQuery) => number | null;

interface RoadTunnelSample {
  readonly order: number;
  readonly tunnel: TunnelShortcutEdge;
  readonly segment: Pick<WorldCaveSegment, 'center' | 'floorY'>;
}

const insidePortals = (t: TunnelShortcutEdge, x: number, z: number, query: TunnelQuery) => {
  if (query === 'route') return true;
  const pts = t.spine2d;
  if (pts.length < 2) return false;
  const grade = query === 'grade';
  return isInsideSpineHalfPlanes(
    x,
    z,
    grade ? t.p0 : pts[0]!,
    pts[1]!,
    grade ? t.p1 : pts[pts.length - 1]!,
    pts[pts.length - 2]!,
    grade ? 0.5 : 0,
  );
};

const sampleTunnelIndex = (
  bins: WorldReachTieredBins<RoadTunnelSample>,
  spans: readonly number[],
  wx: number,
  wz: number,
  query: TunnelQuery,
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
    for (const { order, tunnel, segment } of candidates) {
      if (order > bestOrder) continue;
      const [x, , z] = segment.center;
      const d = Math.hypot(wx - x, wz - z);
      if (!(d <= tunnel.portalRadius + 2.5) || (order === bestOrder && d >= bestD)) continue;
      if (!insidePortals(tunnel, wx, wz, query)) continue;
      // Cave precedence is authored order, not nearest cave. Within a cave the
      // tier's stable insertion order preserves the first sample on a distance tie.
      bestOrder = order;
      bestD = d;
      bestY = segment.floorY;
    }
  }
  return bestY;
};

const samplers = new WeakMap<readonly TunnelShortcutEdge[], TunnelSampler>();

// The shortcut and cave inventories share the same immutable main-spine index.
const tunnelSampler = (tunnels: readonly TunnelShortcutEdge[]): TunnelSampler => {
  const cached = samplers.get(tunnels);
  if (cached) return cached;
  const bins = new WorldReachTieredBins<RoadTunnelSample>(16);
  for (const [order, tunnel] of tunnels.entries()) {
    const segments = spineSegments.get(tunnel.spine3d);
    for (const [i, point] of tunnel.spine3d.entries()) {
      const segment = segments?.[i] ?? { center: point, floorY: point[1] };
      bins.add(point[0], point[2], tunnel.portalRadius + 2.5, {
        order,
        tunnel,
        segment,
      });
    }
  }
  const spans = bins.spansFrom(0);
  const sample: TunnelSampler = (wx, wz, query) => sampleTunnelIndex(bins, spans, wx, wz, query);
  samplers.set(tunnels, sample);
  return sample;
};

const floors = new WeakMap<readonly WorldCompiledCave[], RoadTunnelFloorSampler>();
export const getRoadTunnelFloorSampler = (
  caves: readonly WorldCompiledCave[],
): RoadTunnelFloorSampler => {
  const cached = floors.get(caves);
  if (cached) return cached;
  const sample = tunnelSampler(buildCaveTunnelShortcuts(caves));
  const floor: RoadTunnelFloorSampler = (x, z) => sample(x, z, 'floor');
  floors.set(caves, floor);
  return floor;
};

/** Samples compiled cave floor Y across `connectRoads` through-tunnels. */
export const sampleRoadTunnelFloorAt = (
  caves: readonly WorldCompiledCave[],
  wx: number,
  wz: number,
): number | null => getRoadTunnelFloorSampler(caves)(wx, wz);

type Spine = TunnelShortcutEdge['spine3d'];

const matchesSpine = (
  points: WorldCompiledRoad['points'],
  start: number,
  spine: Spine,
  reverse: boolean,
) =>
  spine.every(([x, y, z], j) => {
    const point = points[start + (reverse ? spine.length - 1 - j : j)]!;
    return point[0] === x && point[1] === y && point[2] === z;
  });

/** joinRoadLeg inserts the complete locked spine in either direction. Match all three
 * coordinates so that a road crossing above a tunnel keeps its surface navigation. */
export const indexTunnelSpines = (caves: readonly WorldCompiledCave[]) => {
  const portals = new Map<string, Spine[]>();
  for (const { spine3d } of buildCaveTunnelShortcuts(caves)) {
    for (const portal of [spine3d[0]!, spine3d[spine3d.length - 1]!]) {
      const key = portal.join(',');
      const candidates = portals.get(key) ?? [];
      candidates.push(spine3d);
      portals.set(key, candidates);
    }
  }
  if (!portals.size) return null;
  return (points: WorldCompiledRoad['points'], i: number) =>
    portals
      .get(points[i]!.join(','))
      ?.find(
        (s) =>
          i + s.length <= points.length &&
          (matchesSpine(points, i, s, false) || matchesSpine(points, i, s, true)),
      )?.length ?? 0;
};

interface TunnelCandidate {
  readonly inLeg: [number, number][];
  readonly spine: readonly (readonly [number, number])[];
  readonly outLeg: [number, number][];
  readonly rev: boolean;
  readonly cost: number;
}

const evalTunnelDirection = (
  start: readonly [number, number],
  goal: readonly [number, number],
  t: TunnelShortcutEdge,
  rev: boolean,
  directDist: number,
  bestCost: number,
  runLeg: (a: readonly [number, number], b: readonly [number, number]) => [number, number][] | null,
  heights: Float32Array,
  gridSize: number,
  size: number,
  maxSlope: number,
): TunnelCandidate | null => {
  const inP = rev ? t.p1 : t.p0;
  const outP = rev ? t.p0 : t.p1;
  const exitDistance = Math.hypot(goal[0] - outP[0], goal[1] - outP[1]);
  const detour = Math.hypot(inP[0] - start[0], inP[1] - start[1]) + exitDistance;
  const tunnelCost = t.lengthM * 0.55;
  // Each slope penalty is nonnegative. Allow for roundoff when summing up to gridSize² steps.
  const ceiling = bestCost * (1 + 4 * Number.EPSILON * gridSize * gridSize);
  if (detour > directDist * 1.45 + 48 || detour + tunnelCost > ceiling) return null;
  const inLeg = runLeg(start, inP);
  if (!inLeg?.length) return null;
  const partial = polylineDistAndCost(inLeg, heights, gridSize, size, maxSlope) + tunnelCost;
  if (partial + exitDistance > ceiling) return null;
  const outLeg = runLeg(outP, goal);
  if (!outLeg?.length) return null;
  const cost = partial + polylineDistAndCost(outLeg, heights, gridSize, size, maxSlope);
  return { inLeg, spine: t.spine2d, outLeg, cost, rev };
};

export const tryPickTunnelShortcut = (
  start: readonly [number, number],
  goal: readonly [number, number],
  directRaw: readonly (readonly [number, number])[] | null,
  tunnels: readonly TunnelShortcutEdge[] | undefined,
  runLeg: (a: readonly [number, number], b: readonly [number, number]) => [number, number][] | null,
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
  let bestCost = polylineDistAndCost(directRaw ?? [], heights, gridSize, size, maxSlope) * 0.92;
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
        bestCost,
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
  if (!bestChoice) return null;
  const { rev, inLeg, outLeg, spine } = bestChoice;
  return { inLeg, outLeg, spine: rev ? [...spine].reverse() : spine };
};
