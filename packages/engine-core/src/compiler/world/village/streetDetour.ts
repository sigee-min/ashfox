import { distToPlacementBox, isPointInPlacement, placementCorners } from '../footprint';
import {
  gridCellIndex,
  isPointDryAndInBounds,
  sampleBaseHeight,
  type PlannedPlacementEntry,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';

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

const samplePoly = (pts: readonly Xz[], stepM: number): readonly Xz[] => {
  const out: Xz[] = [pts[0]!];
  for (let i = 1; i < pts.length; i += 1) {
    const a = out[out.length - 1]!;
    const b = pts[i]!;
    const dist = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.max(1, Math.ceil(dist / stepM));
    for (let k = 1; k <= steps; k += 1) {
      const t = k / steps;
      out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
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
    if (entries.some((e) => segHitsPlacement([ax, az], [bx, bz], e, 0.25))) len += 500;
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
    if (path.some((p) => !isPointDryAndInBounds(env, p[0], p[1], 1))) continue;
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
    const hit = entries.find((e) => segHitsPlacement(a, b, e, margin));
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
  preserveEnds: boolean,
): readonly [Xz, Xz] => {
  let [start, end] = [edge.points[0]!, edge.points[edge.points.length - 1]!];
  if (preserveEnds) return [start, end];
  for (const e of entries) {
    if (isPointInPlacement(e.placement, start[0], start[1], 0.5))
      start = pushOutsideEntry(end, e, env);
    if (isPointInPlacement(e.placement, end[0], end[1], 0.5)) end = pushOutsideEntry(start, e, env);
  }
  return [start, end];
};

const runDetourSetbackPasses = (
  initial: Xz[],
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
  preserveEnds: boolean,
): Xz[] => {
  let pts = initial;
  for (let pass = 0; pass < 8; pass += 1) {
    const span = findBlockedSpan(pts, entries, 0.35);
    if (!span) break;
    const route = bypassPlacement(pts[span.enter]!, pts[span.exit]!, span.blocker, entries, env);
    if (!route) break;
    pts = [...pts.slice(0, span.enter), ...route, ...pts.slice(span.exit + 1)];
  }
  if (preserveEnds) return pts;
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

const detourSingleEdge = (
  env: VillageTerrainEnv,
  edge: StreetEdge,
  entries: readonly PlannedPlacementEntry[],
  hasVillage: boolean,
  preserveEnds = false,
): StreetEdge | null => {
  const [start, end] = resolveDetourEndpoints(edge, entries, env, preserveEnds);
  if (!hasVillage && Math.hypot(end[0] - start[0], end[1] - start[1]) < 3.0) return null;
  const pts = runDetourSetbackPasses(
    [start, ...edge.points.slice(1, -1), end],
    entries,
    env,
    preserveEnds,
  );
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
  preserveEnds = false,
): readonly StreetEdge[] => {
  if (entries.length === 0) return edges;
  return edges
    .map((e) =>
      e.points.length < 2 ? e : detourSingleEdge(env, e, entries, hasVillage, preserveEnds),
    )
    .filter((e): e is StreetEdge => e !== null);
};
