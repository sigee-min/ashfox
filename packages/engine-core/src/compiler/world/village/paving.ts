import type { WorldCompiledLane } from '../contract';
import { distToPolyline2d } from '../landUse';
import {
  gridCellIndex,
  type PlannedVillage,
  type StreetEdge,
  type StreetNode,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { CIVIL_REGIME_PROFILES, URBAN_ROAD_SURFACE_CODES, surfaceIndexOf } from './regime';
import { buildingRoleProfile } from './roles';

export const STONE_SURFACE = surfaceIndexOf('stone');
export const COBBLE_SURFACE = surfaceIndexOf('cobble');
export const GRAVEL_SURFACE = surfaceIndexOf('gravel');
export const ASPHALT_SURFACE = surfaceIndexOf('asphalt');
const CONCRETE_SURFACE = surfaceIndexOf('concrete');

const isUrbanSurface = (surface: number): boolean =>
  surface === ASPHALT_SURFACE ||
  surface === CONCRETE_SURFACE ||
  surface >= URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed;

/**
 * The border laid against a paved surface: always the other stone, so a kerb or gutter reads as its
 * own course instead of dissolving into the street.
 */
export const borderSurfaceOf = (surface: number): number => {
  if (isUrbanSurface(surface)) return URBAN_ROAD_SURFACE_CODES.curbStone;
  if (surface === STONE_SURFACE) return COBBLE_SURFACE;
  if (surface === COBBLE_SURFACE) return STONE_SURFACE;
  return surface === GRAVEL_SURFACE ? surfaceIndexOf('dirt') : GRAVEL_SURFACE;
};

/** What the square itself is paved with. */
export const plazaSurface = (village: PlannedVillage): number => {
  if (village.regime === 'modern_urban') return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  return village.regime === 'rural' ? GRAVEL_SURFACE : STONE_SURFACE;
};

/** Yards that live off a worn path rather than a paved approach. */
const PATH_YARDS: ReadonlySet<string> = new Set(['cottage', 'farm']);

/** What a street, or the path from one door, is paved with. */
export const laneSurfaceOf = (
  village: Pick<PlannedVillage, 'regime' | 'entries'>,
  lane: Pick<WorldCompiledLane, 'rank' | 'targetAlias'>,
): number => {
  const prof = CIVIL_REGIME_PROFILES[village.regime];
  if (lane.targetAlias === undefined) {
    return surfaceIndexOf(lane.rank === 'avenue' ? prof.avenueSurface : prof.streetSurface);
  }
  if (village.regime === 'modern_urban') return URBAN_ROAD_SURFACE_CODES.sidewalkPaver;
  const entry = village.entries.find((e) => e.placement.alias === lane.targetAlias);
  return PATH_YARDS.has(buildingRoleProfile(entry?.placement.role).yard)
    ? GRAVEL_SURFACE
    : STONE_SURFACE;
};

/** Share of the plaza radius laid as one patterned floor, inside its kerb ring. */
export const PLAZA_CORE = 0.86;
/** Cobbles worn around the centerpiece, and the eight courses that drain the square outward. */
const CENTER_APRON_M = 2.3;
const DRAIN_HALF_M = 0.55;

/** True where a paved square changes course: around its centerpiece and along its drains. */
export const isPlazaCobble = (village: PlannedVillage, dx: number, dz: number): boolean => {
  const dist = Math.hypot(dx, dz);
  if (village.center === 'none' || village.regime === 'modern_urban') return false;
  if (dist <= CENTER_APRON_M) return true;
  const turn = Math.atan2(dx, dz) - (village.mainAxisDeg * Math.PI) / 180;
  const eighth = Math.PI / 4;
  const off = turn - Math.round(turn / eighth) * eighth;
  return Math.abs(Math.sin(off)) * dist <= DRAIN_HALF_M;
};

const ROADWAY_MASK = 0.85;

/** Remembers what is already paved, so village paving laid up to a through road stops at its edge. */
export const keepRoadway = (
  env: VillageTerrainEnv,
): { readonly restore: (lock?: Uint8Array) => void } => {
  const [mask, surface] = [env.roadMask.slice(), env.roadSurface.slice()];
  return {
    restore: (lock) => {
      for (let i = 0; i < mask.length; i += 1) {
        if (mask[i]! < ROADWAY_MASK || (lock && !lock[i])) continue;
        env.roadSurface[i] = surface[i]!;
        if (lock) env.roadMask[i] = mask[i]!;
      }
    },
  };
};

const repaveLane = (
  lane: WorldCompiledLane,
  surface: number,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const reach = Math.ceil(lane.width * 0.5);
  for (const [px, , pz] of lane.points) {
    for (let dz = -reach; dz <= reach; dz += env.cellSize) {
      for (let dx = -reach; dx <= reach; dx += env.cellSize) {
        const idx = gridCellIndex(env, px + dx, pz + dz);
        if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
        if (distToPolyline2d(px + dx, pz + dz, lane.points) > lane.width * 0.5) continue;
        env.roadSurface[idx] = surface;
      }
    }
  }
};

/** Lays the square's pattern over every street and road that crosses it. */
export const repavePlaza = (
  village: PlannedVillage,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  if (village.center === 'none') return;
  const [cx, cz] = village.plazaCenter;
  const reach = Math.floor(village.plazaRadius * PLAZA_CORE);
  const surface = plazaSurface(village);
  for (let dz = -reach; dz <= reach; dz += env.cellSize) {
    for (let dx = -reach; dx <= reach; dx += env.cellSize) {
      const idx = gridCellIndex(env, cx + dx, cz + dz);
      if (Math.hypot(dx, dz) > reach || buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] = isPlazaCobble(village, dx, dz) ? borderSurfaceOf(surface) : surface;
    }
  }
};

export interface UrbanIntersection {
  readonly node: StreetNode;
  readonly boxHalf: number;
  readonly branches: readonly { readonly edge: StreetEdge; readonly dir: Xz }[];
}

const edgeOutgoingDir = (edge: StreetEdge, fromStart: boolean): Xz | null => {
  const pts = edge.points;
  if (pts.length < 2) return null;
  const a = fromStart ? pts[0]! : pts[pts.length - 1]!;
  const b = fromStart ? pts[1]! : pts[pts.length - 2]!;
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  return len > 1e-4 ? [(b[0] - a[0]) / len, (b[1] - a[1]) / len] : null;
};

export const collectUrbanIntersections = (
  village: PlannedVillage,
): readonly UrbanIntersection[] => {
  const byNode = new Map<string, { edge: StreetEdge; dir: Xz }[]>();
  for (const edge of village.streetGraph.edges) {
    const startDir = edgeOutgoingDir(edge, true);
    if (startDir) {
      const list = byNode.get(edge.fromId) ?? [];
      list.push({ edge, dir: startDir });
      byNode.set(edge.fromId, list);
    }
    const endDir = edgeOutgoingDir(edge, false);
    if (endDir) {
      const list = byNode.get(edge.toId) ?? [];
      list.push({ edge, dir: endDir });
      byNode.set(edge.toId, list);
    }
  }
  const out: UrbanIntersection[] = [];
  for (const node of village.streetGraph.nodes) {
    const branches = byNode.get(node.id) ?? [];
    if (branches.length < 2) continue;
    const isCorner =
      branches.length === 2 &&
      Math.abs(
        branches[0]!.dir[0] * branches[1]!.dir[0] + branches[0]!.dir[1] * branches[1]!.dir[1],
      ) < 0.85;
    if (branches.length < 3 && !isCorner && node.kind !== 'plaza') continue;
    const maxW = Math.max(...branches.map((b) => b.edge.width));
    out.push({ node, boxHalf: maxW * 0.5 + 0.5, branches });
  }
  return out;
};

const isNearIntersection = (
  wx: number,
  wz: number,
  intersections: readonly UrbanIntersection[],
): boolean =>
  intersections.some(
    (ix) => Math.hypot(wx - ix.node.pos[0], wz - ix.node.pos[1]) <= ix.boxHalf + 2.6,
  );

const stampUrbanLaneCenter = (
  lane: WorldCompiledLane,
  intersections: readonly UrbanIntersection[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  let arcLen = 0;
  for (let i = 1; i < lane.points.length; i += 1) {
    const [a, b] = [lane.points[i - 1]!, lane.points[i]!];
    const segLen = Math.hypot(b[0] - a[0], b[2] - a[2]);
    const dashedCode =
      Math.abs(b[0] - a[0]) > Math.abs(b[2] - a[2])
        ? URBAN_ROAD_SURFACE_CODES.asphaltLaneDashedX
        : URBAN_ROAD_SURFACE_CODES.asphaltLaneDashed;
    const steps = Math.max(1, Math.ceil(segLen / 0.5));
    for (let s = 0; s <= steps; s += 1) {
      const t = s / steps;
      const [wx, wz] = [a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t];
      const dist = arcLen + segLen * t;
      if (isNearIntersection(wx, wz, intersections)) continue;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] =
        Math.floor(dist) % 14 === 7 ? URBAN_ROAD_SURFACE_CODES.manholeCover : dashedCode;
    }
    arcLen += segLen;
  }
};

const stampCrosswalkBranch = (
  ix: UrbanIntersection,
  edge: StreetEdge,
  dir: Xz,
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const [ux, uz] = dir;
  const [px, pz] = [-uz, ux];
  const crosswalkCode =
    Math.abs(ux) > Math.abs(uz)
      ? URBAN_ROAD_SURFACE_CODES.asphaltCrosswalkX
      : URBAN_ROAD_SURFACE_CODES.asphaltCrosswalk;
  const halfW = Math.max(1.2, edge.width * 0.5 - 0.35);
  for (let along = ix.boxHalf; along <= ix.boxHalf + 2.2; along += 0.5) {
    for (let across = -halfW; across <= halfW; across += 0.5) {
      const wx = ix.node.pos[0] + ux * along + px * across;
      const wz = ix.node.pos[1] + uz * along + pz * across;
      const idx = gridCellIndex(env, wx, wz);
      if (buildingsMask[idx] || env.roadMask[idx]! < 0.9) continue;
      env.roadSurface[idx] = crosswalkCode;
    }
  }
};

const stampUrbanCrosswalks = (
  intersections: readonly UrbanIntersection[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  for (const ix of intersections) {
    for (const { edge, dir } of ix.branches) {
      stampCrosswalkBranch(ix, edge, dir, env, buildingsMask);
    }
  }
};

/** Stamps dashed lane markings, manholes, and intersection crosswalks for `modern_urban` streets. */
export const stampModernUrbanRoadMarkings = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  if (village.regime !== 'modern_urban') return;
  const streets = lanes.filter((l) => l.targetAlias === undefined);
  const intersections = collectUrbanIntersections(village);
  for (const lane of streets) stampUrbanLaneCenter(lane, intersections, env, buildingsMask);
  stampUrbanCrosswalks(intersections, env, buildingsMask);
};

/**
 * Door paths stop at the street's edge and side streets at the avenue's, whatever was laid last.
 */
export const repaveStreetOrder = (
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
  env: VillageTerrainEnv,
  buildingsMask: Uint8Array,
): void => {
  const streets = lanes.filter((l) => l.targetAlias === undefined);
  const order = [...streets].sort(
    (a, b) => Number(a.rank === 'avenue') - Number(b.rank === 'avenue'),
  );
  for (const lane of order) repaveLane(lane, laneSurfaceOf(village, lane), env, buildingsMask);
  stampModernUrbanRoadMarkings(village, lanes, env, buildingsMask);
};
