import type { WorldCompiledParcel, WorldCompiledPlacement } from '../contract';
import { placementsOverlap } from '../footprint';
import {
  distToSegment2d,
  measureSiteTerrain,
  sampleBaseHeight,
  type PlannedPlacementEntry,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';

const ROLE_PREF_RULES: readonly (readonly [
  RegExp,
  readonly WorldCompiledParcel['districtRole'][],
  number,
  number,
])[] = [
  [/chapel|keep|citadel|temple|hall/i, ['citadel_acropolis', 'civic_plaza'], 0, 3],
  [/tavern|inn|blacksmith|forge|shop|market/i, ['market_ward', 'civic_plaza'], 0, 2],
  [/barn|mill|farm/i, ['rural_homestead', 'outskirts_farmland'], 0, 4],
];

export const rolePreference = (structureId: string, parcel: WorldCompiledParcel): number => {
  for (const [pattern, roles, matchScore, missScore] of ROLE_PREF_RULES) {
    if (!pattern.test(structureId)) continue;
    const idx = roles.indexOf(parcel.districtRole);
    return idx >= 0 ? matchScore + idx : missScore;
  }
  return parcel.districtRole === 'artisan_residential' || parcel.districtRole === 'rural_homestead'
    ? 0
    : 2;
};

export const markOverlappingParcels = (
  entry: PlannedPlacementEntry,
  alias: string,
  parcels: WorldCompiledParcel[],
): void => {
  for (let i = 0; i < parcels.length; i += 1) {
    const p = parcels[i]!;
    if (p.occupiedBy) continue;
    const box = {
      position: [p.center[0], 0, p.center[1]] as const,
      facingDeg: p.streetFacingDeg,
      footprint: [p.width, p.depth] as const,
    };
    if (placementsOverlap(entry.placement, box)) parcels[i] = { ...p, occupiedBy: alias };
  }
};

const buildingCorners = (
  cx: number,
  cz: number,
  facingDeg: number,
  footprint: readonly [number, number],
): readonly Xz[] => {
  const rad = (facingDeg * Math.PI) / 180;
  const [c, s] = [Math.cos(rad), Math.sin(rad)];
  const [hw, hd] = [footprint[0] * 0.5, footprint[1] * 0.5];
  return [
    [-hw, -hd],
    [hw, -hd],
    [hw, hd],
    [-hw, hd],
  ].map(([lx, lz]) => [cx + c * lx + s * lz, cz - s * lx + c * lz] as const);
};

const hitsStreetEdges = (
  cx: number,
  cz: number,
  facingDeg: number,
  footprint: readonly [number, number],
  edges: readonly StreetEdge[],
): boolean => {
  const corners = buildingCorners(cx, cz, facingDeg, footprint);
  for (const edge of edges) {
    const gap = edge.width * 0.5 + 0.25;
    for (let i = 1; i < edge.points.length; i += 1) {
      const [a, b] = [edge.points[i - 1]!, edge.points[i]!];
      if (distToSegment2d([cx, cz], a, b) < gap + Math.min(footprint[0], footprint[1]) * 0.25) {
        return true;
      }
      if (corners.some((pt) => distToSegment2d(pt, a, b) < gap)) return true;
    }
  }
  return false;
};

export const isSiteClearOfNeighbors = (
  cx: number,
  cz: number,
  facing: number,
  footprint: readonly [number, number],
  entries: readonly PlannedPlacementEntry[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
): boolean => {
  if (hitsStreetEdges(cx, cz, facing, footprint, edges)) return false;
  const cand = { position: [cx, 0, cz] as const, facingDeg: facing, footprint };
  const overlaps = (p: WorldCompiledPlacement): boolean =>
    placementsOverlap(cand, {
      ...p,
      footprint: [p.footprint[0] + 3.6, p.footprint[1] + 3.6],
    });
  return !entries.some((e) => overlaps(e.placement)) && !priorPlacements.some(overlaps);
};

export const fitsWithoutOverlap = (
  env: VillageTerrainEnv,
  cx: number,
  cz: number,
  facing: number,
  footprint: readonly [number, number],
  plazaCenter: Xz,
  plazaRadius: number,
  entries: readonly PlannedPlacementEntry[],
  priorPlacements: readonly WorldCompiledPlacement[],
  edges: readonly StreetEdge[],
): boolean => {
  const stats = measureSiteTerrain(env, cx, cz, facing, footprint);
  if (stats.outOfBounds || stats.wet || stats.relief > 9.5) return false;
  if (
    Math.hypot(cx - plazaCenter[0], cz - plazaCenter[1]) <
    plazaRadius + Math.min(footprint[0], footprint[1]) * 0.4 + 2.0
  ) {
    return false;
  }
  return isSiteClearOfNeighbors(cx, cz, facing, footprint, entries, priorPlacements, edges);
};

export const nearestStreetElevAndDist = (
  pt: Xz,
  edges: readonly StreetEdge[],
  plazaCenter: Xz,
  env: VillageTerrainEnv,
): { readonly dist: number; readonly elev: number } => {
  let best = plazaCenter;
  let bestD = Math.hypot(pt[0] - plazaCenter[0], pt[1] - plazaCenter[1]);
  for (const edge of edges) {
    for (const p of edge.points) {
      const d = Math.hypot(pt[0] - p[0], pt[1] - p[1]);
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
  }
  return {
    dist: bestD,
    elev: Math.round(sampleBaseHeight(env, best[0], best[1])),
  };
};
