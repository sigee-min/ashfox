import {
  urbanJunctions,
  JUNCTION_PAD,
  type UrbanJunctions,
  type UrbanIntersection,
} from './junctions';
import type { WorldCompiledLane } from '../contract';
import {
  gridCellIndex,
  type PlannedVillage,
  type StreetEdge,
  type VillageTerrainEnv,
  type Xz,
} from './contract';
import { repaveLane } from './pavingIndex';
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

const ROADWAY_MASK = 0.85;

interface PavingGridBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
}

type WorldBox = [minX: number, maxX: number, minZ: number, maxZ: number];

interface RoadwaySnapshot {
  readonly indices: readonly number[];
  readonly masks: readonly number[];
  readonly surfaces: readonly number[];
}

const expandWorldBox = (box: WorldBox, x: number, z: number, radius: number): void => {
  const r = Math.max(0, radius);
  if (x - r < box[0]) box[0] = x - r;
  if (x + r > box[1]) box[1] = x + r;
  if (z - r < box[2]) box[2] = z - r;
  if (z + r > box[3]) box[3] = z + r;
};

const expandUrbanCrosswalkBounds = (box: WorldBox, village: PlannedVillage): void => {
  if (village.regime !== 'modern_urban') return;
  for (const ix of urbanJunctions(village.streetGraph).ordered) {
    const maxCrosswalkHalfW = Math.max(1.2, ix.boxHalf - 0.85);
    expandWorldBox(
      box,
      ix.node.pos[0],
      ix.node.pos[1],
      Math.hypot(ix.boxHalf + 2.2, maxCrosswalkHalfW),
    );
  }
};

const settlementPavingBounds = (
  env: VillageTerrainEnv,
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
): PavingGridBounds | null => {
  if (env.gridSize <= 0) return null;
  const box: WorldBox = [Infinity, -Infinity, Infinity, -Infinity];
  expandWorldBox(box, village.plazaCenter[0], village.plazaCenter[1], village.plazaRadius + 2.0);
  for (const lane of lanes) {
    const reach = Math.max(Math.ceil(lane.width * 0.5), lane.width * 0.5 + 0.1 * env.cellSize);
    for (const [px, , pz] of lane.points) expandWorldBox(box, px, pz, reach);
  }
  for (const entry of village.entries) {
    const p = entry.placement;
    const halfLat = Math.min(2.4, Math.max(1.4, p.footprint[0] * 0.3));
    const depthEnd = p.footprint[1] * 0.5 + 3.2;
    expandWorldBox(box, p.position[0], p.position[2], Math.hypot(depthEnd + 0.75, halfLat + 0.75));
  }
  expandUrbanCrosswalkBounds(box, village);
  const half = env.size * 0.5;
  const maxG = env.gridSize - 1;
  return {
    minX: Math.max(0, Math.min(maxG, Math.floor((box[0] + half) / env.cellSize) - 1)),
    maxX: Math.max(0, Math.min(maxG, Math.ceil((box[1] + half) / env.cellSize) + 1)),
    minZ: Math.max(0, Math.min(maxG, Math.floor((box[2] + half) / env.cellSize) - 1)),
    maxZ: Math.max(0, Math.min(maxG, Math.ceil((box[3] + half) / env.cellSize) + 1)),
  };
};

const captureRoadwayCells = (env: VillageTerrainEnv, bounds: PavingGridBounds): RoadwaySnapshot => {
  const indices: number[] = [];
  const masks: number[] = [];
  const surfaces: number[] = [];
  for (let gz = bounds.minZ; gz <= bounds.maxZ; gz += 1) {
    const row = gz * env.gridSize;
    for (let gx = bounds.minX; gx <= bounds.maxX; gx += 1) {
      const idx = row + gx;
      const maskVal = env.roadMask[idx]!;
      if (maskVal < ROADWAY_MASK) continue;
      indices.push(idx);
      masks.push(maskVal);
      surfaces.push(env.roadSurface[idx]!);
    }
  }
  return { indices, masks, surfaces };
};

const restoreRoadwayCells = (
  env: VillageTerrainEnv,
  snapshot: RoadwaySnapshot,
  lock?: Uint8Array,
): void => {
  const { indices, masks, surfaces } = snapshot;
  for (let i = 0; i < indices.length; i += 1) {
    const idx = indices[i]!;
    if (lock && !lock[idx]) continue;
    env.roadSurface[idx] = surfaces[i]!;
    if (lock) env.roadMask[idx] = masks[i]!;
  }
};

/**
 * Remembers already-paved cells within a settlement's clipped grid footprint so village paving
 * laid up to a through road stops at its edge without cloning full-world buffers.
 */
export const keepRoadway = (
  env: VillageTerrainEnv,
  village: PlannedVillage,
  lanes: readonly WorldCompiledLane[],
): { readonly restore: (lock?: Uint8Array) => void } => {
  const bounds = settlementPavingBounds(env, village, lanes);
  if (!bounds) return { restore: () => undefined };
  const snapshot = captureRoadwayCells(env, bounds);
  return {
    restore: (lock) => restoreRoadwayCells(env, snapshot, lock),
  };
};

const stampUrbanLaneCenter = (
  lane: WorldCompiledLane,
  intersections: UrbanJunctions,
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
      if (intersections.near(wx, wz, JUNCTION_PAD.secondary)) continue;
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
  const intersections = urbanJunctions(village.streetGraph);
  for (const lane of streets) stampUrbanLaneCenter(lane, intersections, env, buildingsMask);
  stampUrbanCrosswalks(intersections.ordered, env, buildingsMask);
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
