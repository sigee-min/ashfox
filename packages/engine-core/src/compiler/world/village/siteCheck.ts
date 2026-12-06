import type {
  WorldCompiledParcel,
  WorldCompiledPlacement,
  WorldStructureCatalog,
  WorldStructureRef,
} from '../contract';
import type { WorldSettlementSpec } from '../../../project/world/contract';
import { failWorldImport } from '../../../project/world/parseSpec';
import { isPointInPlacement, placementsOverlap } from '../footprint';
import {
  doorThresholdOf,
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

const segHitsPlacementBox = (
  box: {
    readonly position: readonly [number, number, number];
    readonly facingDeg: number;
    readonly footprint: readonly [number, number];
  },
  a: Xz,
  b: Xz,
  gap: number,
): boolean => {
  const steps = Math.max(2, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 1.5));
  for (let s = 0; s <= steps; s += 1) {
    const t = s / steps;
    if (isPointInPlacement(box, a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, gap)) {
      return true;
    }
  }
  return false;
};

const hitsStreetEdges = (
  cx: number,
  cz: number,
  facingDeg: number,
  footprint: readonly [number, number],
  edges: readonly StreetEdge[],
): boolean => {
  const box = { position: [cx, 0, cz] as const, facingDeg, footprint };
  for (const edge of edges) {
    const gap = edge.width * 0.5 + 0.15;
    for (let i = 1; i < edge.points.length; i += 1) {
      if (segHitsPlacementBox(box, edge.points[i - 1]!, edge.points[i]!, gap)) return true;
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

export interface SettlementKeepout {
  readonly at: Xz;
  readonly radius: number;
}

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
  keepouts: readonly SettlementKeepout[] = [],
  maxRelief = 9.5,
): boolean => {
  const stats = measureSiteTerrain(env, cx, cz, facing, footprint);
  if (stats.outOfBounds || stats.wet || stats.relief > maxRelief) return false;
  if (
    Math.hypot(cx - plazaCenter[0], cz - plazaCenter[1]) <
    plazaRadius + Math.min(footprint[0], footprint[1]) * 0.4 + 2.0
  ) {
    return false;
  }
  const halfR = Math.max(footprint[0], footprint[1]) * 0.5 + 2.0;
  if (keepouts.some((k) => Math.hypot(cx - k.at[0], cz - k.at[1]) < k.radius + halfR)) {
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

const footprintExtents = (
  facingDeg: number,
  fp: readonly [number, number],
): readonly [number, number] => {
  const rot = ((Math.round(facingDeg / 90) % 2) + 2) % 2 === 1;
  return rot ? [fp[1], fp[0]] : fp;
};

const clampYToNeighbor = (
  y: number,
  cx: number,
  cz: number,
  rw: number,
  rd: number,
  p: WorldCompiledPlacement,
  cellSize: number,
): number => {
  const [ew, ed] = footprintExtents(p.facingDeg, p.footprint);
  const gap =
    Math.max(0, Math.abs(cx - p.position[0]) - (rw + ew) * 0.5) +
    Math.max(0, Math.abs(cz - p.position[2]) - (rd + ed) * 0.5);
  if (gap >= 10) return y;
  const maxDh = Math.max(1, Math.floor(gap / cellSize));
  return Math.max(p.padElevation - maxDh, Math.min(p.padElevation + maxDh, y));
};

export const clampPadYToStreetAndNeighbors = (
  rawY: number,
  cx: number,
  cz: number,
  facing: number,
  fp: readonly [number, number],
  edges: readonly StreetEdge[],
  plazaCenter: Xz,
  entries: readonly PlannedPlacementEntry[],
  env: VillageTerrainEnv,
): number => {
  const door = doorThresholdOf([cx, cz], facing, fp, 1.5);
  const st = nearestStreetElevAndDist(door, edges, plazaCenter, env);
  const stDh = Math.max(2, Math.floor(st.dist / env.cellSize) - 2);
  let y = Math.max(st.elev - stDh, Math.min(st.elev + stDh, rawY));
  const [rw, rd] = footprintExtents(facing, fp);
  for (const e of entries) {
    y = clampYToNeighbor(y, cx, cz, rw, rd, e.placement, env.cellSize);
  }
  return Math.max(env.seaLevel + 2, y);
};

export interface BuildingRequest {
  readonly structure: string;
  readonly alias: string;
  readonly footprint: readonly [number, number];
  readonly at?: Xz;
  readonly offset?: readonly [number, number, number];
  readonly facingDeg?: number;
  readonly span: WorldSettlementSpec['places'][number]['span'];
  readonly structureRef?: WorldStructureRef;
}

export const collectRequests = (
  spec: WorldSettlementSpec,
  structures: WorldStructureCatalog,
  file: string,
): {
  readonly explicit: readonly BuildingRequest[];
  readonly auto: readonly BuildingRequest[];
} => {
  const explicit: BuildingRequest[] = [];
  const auto: BuildingRequest[] = [];
  const resolveRef = (alias: string, span: BuildingRequest['span']) =>
    structures.get(alias) ??
    failWorldImport(file, span, 'resolved structure import', alias, [...structures.keys()]);
  for (const p of spec.places) {
    const ref = resolveRef(p.structure, p.span);
    explicit.push({
      structure: ref.id,
      alias: p.alias,
      footprint: [ref.size[0], ref.size[2]],
      offset: p.offset,
      facingDeg: p.facingDeg,
      span: p.span,
      structureRef: ref,
    });
  }
  for (const b of spec.village?.buildings ?? []) {
    const ref = resolveRef(b.structure, b.span);
    const req: BuildingRequest = {
      structure: ref.id,
      alias: b.alias,
      footprint: [ref.size[0], ref.size[2]],
      ...(b.at ? { at: b.at } : {}),
      ...(b.offset ? { offset: b.offset } : {}),
      ...(b.facingDeg !== undefined ? { facingDeg: b.facingDeg } : {}),
      span: b.span,
      structureRef: ref,
    };
    if (req.at || req.offset) explicit.push(req);
    else auto.push(req);
  }
  return { explicit, auto };
};
