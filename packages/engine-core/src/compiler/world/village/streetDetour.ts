import { distToPlacementBox, isPointInPlacement, placementCorners } from '../footprint';
import {
  gridCellIndex,
  isPointDryAndInBounds,
  isWetCell,
  type BuildingMask,
  sampleBaseHeight,
  type PlannedPlacementEntry,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { nearbyStreetPlacements } from './clearance';
import type { ExplicitBuildingDisc } from './streetContext';
import { rasterizePavingSegment } from './urbanCurb';
import { isSegmentDry } from './streetTrace';

const segHitsPlacement = (a: Xz, b: Xz, entry: PlannedPlacementEntry, margin: number): boolean => {
  const steps = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 0.8));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    if (
      isPointInPlacement(
        entry.placement,
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        margin,
      )
    ) {
      return true;
    }
  }
  return false;
};

const firstBlocker = (entries: readonly PlannedPlacementEntry[], a: Xz, b: Xz, margin: number) =>
  nearbyStreetPlacements(entries, a, b, margin).find(({ value }) =>
    segHitsPlacement(a, b, value, margin),
  )?.value;

/** Walks a path onto the integer grid the voxel steps are graded on, dropping repeated cells. */
const samplePoly = (pts: readonly Xz[], stepM: number): readonly Xz[] => {
  const out: Xz[] = [[Math.round(pts[0]![0]), Math.round(pts[0]![1])]];
  const push = (x: number, z: number): void => {
    const last = out[out.length - 1]!;
    if (x !== last[0] || z !== last[1]) out.push([x, z]);
  };
  for (let i = 1; i < pts.length; i += 1) {
    const a = out[out.length - 1]!;
    const b = pts[i]!;
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.ceil(dist / stepM));
    for (let k = 1; k <= steps; k += 1) {
      const t = k / steps;
      push(Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t));
    }
  }
  return out;
};

const expandedCorners = (entry: PlannedPlacementEntry, pad: number): readonly Xz[] => {
  const [cx, cz] = [entry.placement.position[0], entry.placement.position[2]];
  return placementCorners(entry.placement).map(([x, z]): Xz => {
    const dx = x - cx;
    const dz = z - cz;
    const len = Math.max(1e-4, Math.hypot(dx, dz));
    return [x + (dx / len) * pad, z + (dz / len) * pad];
  });
};

const pathCost = (pts: readonly Xz[], entries: readonly PlannedPlacementEntry[]): number => {
  let len = 0;
  for (let i = 1; i < pts.length; i += 1) {
    const [ax, az] = pts[i - 1]!;
    const [bx, bz] = pts[i]!;
    len += Math.hypot(bx - ax, bz - az);
    if (firstBlocker(entries, pts[i - 1]!, pts[i]!, 0.25)) len += 500;
  }
  return len;
};

const scoreRingPaths = (
  a: Xz,
  b: Xz,
  c1: Xz,
  c2: Xz,
  all: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): { readonly path: readonly Xz[]; readonly score: number } | null => {
  let best: readonly Xz[] | null = null;
  let bestScore = Infinity;
  for (const path of [
    [a, c1, b],
    [a, c1, c2, b],
  ] as const) {
    if (path.some((p, i) => i > 0 && !isSegmentDry(env, path[i - 1]!, p))) continue;
    const sc = pathCost(path, all);
    if (sc < bestScore) {
      bestScore = sc;
      best = path;
    }
  }
  return best ? { path: best, score: bestScore } : null;
};

const pickBestBypassInRing = (
  a: Xz,
  b: Xz,
  ring: readonly Xz[],
  all: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): { readonly path: readonly Xz[]; readonly score: number } | null => {
  let best: { readonly path: readonly Xz[]; readonly score: number } | null = null;
  for (let i = 0; i < 4; i += 1) {
    for (const step of [1, -1] as const) {
      const cand = scoreRingPaths(a, b, ring[i]!, ring[(i + step + 4) % 4]!, all, env);
      if (cand && (!best || cand.score < best.score)) best = cand;
    }
  }
  return best && best.score < 450 ? best : null;
};

const bypassPlacement = (
  a: Xz,
  b: Xz,
  blocker: PlannedPlacementEntry,
  all: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): readonly Xz[] | null => {
  for (const pad of [2.5, 3.4, 1.9]) {
    const picked = pickBestBypassInRing(a, b, expandedCorners(blocker, pad), all, env);
    if (picked) return picked.path;
  }
  return null;
};

const pushOutsideEntry = (toward: Xz, entry: PlannedPlacementEntry, env: VillageTerrainEnv): Xz => {
  const door = entry.doorThreshold;
  if (
    isPointDryAndInBounds(env, door[0], door[1], 1) &&
    distToPlacementBox(entry.placement, door[0], door[1]) >= 0.8
  ) {
    return door;
  }
  const dx = toward[0] - entry.placement.position[0];
  const dz = toward[1] - entry.placement.position[2];
  const len = Math.max(1e-4, Math.hypot(dx, dz));
  const r = Math.hypot(entry.placement.footprint[0], entry.placement.footprint[1]) * 0.5 + 1.8;
  return [
    entry.placement.position[0] + (dx / len) * r,
    entry.placement.position[2] + (dz / len) * r,
  ];
};

const findBlockedSpan = (
  pts: readonly Xz[],
  entries: readonly PlannedPlacementEntry[],
  margin: number,
): {
  readonly blocker: PlannedPlacementEntry;
  readonly enter: number;
  readonly exit: number;
} | null => {
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const hit = firstBlocker(entries, a, b, margin);
    if (!hit) continue;
    let exit = i + 1;
    while (
      exit < pts.length - 1 &&
      isPointInPlacement(hit.placement, pts[exit]![0], pts[exit]![1], margin + 0.15)
    ) {
      exit += 1;
    }
    return { blocker: hit, enter: i, exit };
  }
  return null;
};

const resolveDetourEndpoints = (
  edge: StreetEdge,
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): readonly [Xz, Xz] => {
  let [start, end] = [edge.points[0]!, edge.points[edge.points.length - 1]!];

  // Resume in source order after a push, even if the new point lies in another bin.
  let after = -1;
  const next = (point: Xz) =>
    nearbyStreetPlacements(entries, point, point, 0.5).find(
      ({ order, value }) => order > after && isPointInPlacement(value.placement, ...point, 0.5),
    );
  for (;;) {
    const left = next(start);
    const right = next(end);
    if (!left && !right) break;
    after = Math.min(left?.order ?? Infinity, right?.order ?? Infinity);
    if (left?.order === after) start = pushOutsideEntry(end, left.value, env);
    if (right?.order === after) end = pushOutsideEntry(start, right.value, env);
  }
  return [start, end];
};

const avoidBuildings = (
  initial: readonly Xz[],
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): readonly Xz[] | null => {
  let pts = initial;
  for (let pass = 0; pass < 8; pass += 1) {
    const span = findBlockedSpan(pts, entries, 0.35);
    if (!span) return pts;
    const route = bypassPlacement(pts[span.enter]!, pts[span.exit]!, span.blocker, entries, env);
    if (!route) return null;
    pts = [...pts.slice(0, span.enter), ...route, ...pts.slice(span.exit + 1)];
  }
  return findBlockedSpan(pts, entries, 0.35) ? null : pts;
};

// A wider setback is optional once the street itself clears the buildings.
const widenSetback = (
  initial: readonly Xz[],
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
) => {
  let pts = initial;
  for (let pass = 0; pass < 4; pass += 1) {
    const setback = findBlockedSpan(pts, entries, 1.85);
    if (!setback) break;
    const [enter, exit] = [
      Math.max(0, setback.enter - 2),
      Math.min(pts.length - 1, setback.exit + 2),
    ];
    const route = bypassPlacement(pts[enter]!, pts[exit]!, setback.blocker, entries, env);
    if (!route) break;
    const cand = [...pts.slice(0, enter), ...route, ...pts.slice(exit + 1)];
    if (findBlockedSpan(cand, entries, 0.35)) break;
    pts = cand;
  }
  return pts;
};

// Check the very same raster band the painter will use, including any cells
// between snapped waypoints. A diagonal needs a painted cardinal link.
const continuousLeg = (
  a: Xz,
  b: Xz,
  width: number,
  env: VillageTerrainEnv,
  mask: BuildingMask,
): boolean => {
  const cells = new Set<number>();
  const length = rasterizePavingSegment(env, a[0], a[1], b[0], b[1], width / 2, (inner) => ({
    minDistance: 0,
    maxDistance: inner,
    paint: (idx) => {
      if (!mask[idx] && !isWetCell(env, idx)) cells.add(idx);
    },
  }));
  const steps = Math.max(1, Math.ceil((2 * length) / env.cellSize));
  let prev = gridCellIndex(env, a[0], a[1]);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const idx = gridCellIndex(env, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
    if (!cells.has(idx)) return false;
    const dx = (idx % env.gridSize) - (prev % env.gridSize);
    if (dx && idx - prev !== dx && !cells.has(prev + dx) && !cells.has(idx - dx)) return false;
    prev = idx;
  }
  return true;
};

export const detourDoorPath = (
  points: readonly Xz[],
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
  mask: BuildingMask,
  width: number,
): readonly Xz[] | null => {
  const route = avoidBuildings(points, entries, env);
  if (!route || route.length < 2) return null;
  const snapped = samplePoly(route, Math.max(1.2, env.cellSize));
  if (snapped.length < 2 || findBlockedSpan(snapped, entries, 0)) return null;
  const half = env.size / 2;
  for (const [i, point] of snapped.entries()) {
    if (Math.max(Math.abs(point[0]), Math.abs(point[1])) > half) return null;
    if (i > 0 && !continuousLeg(snapped[i - 1]!, point, width, env, mask)) return null;
  }
  return snapped;
};

const detourSingleEdge = (
  env: VillageTerrainEnv,
  edge: StreetEdge,
  entries: readonly PlannedPlacementEntry[],
  hasVillage: boolean,
): StreetEdge | null => {
  const [start, end] = resolveDetourEndpoints(edge, entries, env);
  if (!hasVillage && Math.hypot(end[0] - start[0], end[1] - start[1]) < 3.0) return null;
  const clear = avoidBuildings([start, ...edge.points.slice(1, -1), end], entries, env);
  if (!clear) return null;
  const pts = widenSetback(clear, entries, env);
  const resampled = samplePoly(pts, Math.max(1.2, env.cellSize));
  const last = resampled[resampled.length - 1]!;
  const hEnd = Math.round(sampleBaseHeight(env, last[0], last[1]));
  if (env.riverMask[gridCellIndex(env, last[0], last[1])]! >= 0.3 && hEnd <= env.seaLevel) {
    return null;
  }
  return { ...edge, points: resampled };
};

/** Reroutes street graph edges cleanly around final placed building footprints. */
export const detourGraphEdgesAroundEntries = (
  env: VillageTerrainEnv,
  edges: readonly StreetEdge[],
  entries: readonly PlannedPlacementEntry[],
  hasVillage: boolean,
): readonly StreetEdge[] => {
  if (entries.length === 0) return edges;
  return edges
    .map((e) => (e.points.length < 2 ? e : detourSingleEdge(env, e, entries, hasVillage)))
    .filter((e): e is StreetEdge => e !== null);
};

const segmentHitsOtherBox = (
  boxes: readonly ExplicitBuildingDisc[],
  a: Xz,
  b: Xz,
  endPos: Xz,
): boolean => {
  const [vx, vz] = [b[0] - a[0], b[1] - a[1]];
  const len2 = vx * vx + vz * vz;
  if (len2 < 1e-4) return false;
  for (const bx of boxes) {
    if (Math.hypot(endPos[0] - bx.x, endPos[1] - bx.z) <= bx.r + 0.5) continue;
    const t = Math.max(0, Math.min(1, ((bx.x - a[0]) * vx + (bx.z - a[1]) * vz) / len2));
    const [px, pz] = [a[0] + vx * t, a[1] + vz * t];
    if (Math.hypot(px - bx.x, pz - bx.z) < bx.r + 1.0) return true;
  }
  return false;
};

const pickClearElbowAround = (
  boxes: readonly ExplicitBuildingDisc[],
  bx: ExplicitBuildingDisc,
  from: Xz,
  to: Xz,
  rx: number,
  rz: number,
  pref: number,
): Xz => {
  for (const pad of [3, 5]) {
    for (const side of [pref, -pref]) {
      const elbow: Xz = [
        Math.round(bx.x + rx * side * (bx.r + pad)),
        Math.round(bx.z + rz * side * (bx.r + pad)),
      ];
      if (
        !segmentHitsOtherBox(boxes, from, elbow, to) &&
        !segmentHitsOtherBox(boxes, elbow, to, to)
      ) {
        return elbow;
      }
    }
  }
  return [Math.round(bx.x + rx * pref * (bx.r + 5)), Math.round(bx.z + rz * pref * (bx.r + 5))];
};

/** Picks an orthogonal cardinal elbow detour around explicit `place` footprints intersecting a gate avenue. */
export const findGateDetourElbow = (
  boxes: readonly ExplicitBuildingDisc[],
  from: Xz,
  to: Xz,
): Xz | undefined => {
  const [vx, vz] = [to[0] - from[0], to[1] - from[1]];
  const len2 = vx * vx + vz * vz;
  if (len2 < 1e-4) return undefined;
  const len = Math.sqrt(len2);
  const [rx, rz] = Math.abs(vz) >= Math.abs(vx) ? [-Math.sign(vz), 0] : [0, Math.sign(vx)];
  for (const bx of boxes) {
    if (
      Math.hypot(from[0] - bx.x, from[1] - bx.z) <= bx.r + 0.5 ||
      Math.hypot(to[0] - bx.x, to[1] - bx.z) <= bx.r + 0.5
    ) {
      continue;
    }
    const t = Math.max(0, Math.min(1, ((bx.x - from[0]) * vx + (bx.z - from[1]) * vz) / len2));
    const [px, pz] = [from[0] + vx * t, from[1] + vz * t];
    if (Math.hypot(px - bx.x, pz - bx.z) >= bx.r + 1.5 || len < 1) continue;
    const pref = (px - bx.x) * rx + (pz - bx.z) * rz >= 0 ? 1 : -1;
    return pickClearElbowAround(boxes, bx, from, to, rx, rz, pref);
  }
  return undefined;
};
