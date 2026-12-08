import type { WorldCompiledLane } from '../contract';
import { distToPolyline2d } from '../landUse';
import { gridCellIndex, type PlannedVillage, type VillageTerrainEnv } from './contract';
import { CIVIL_REGIME_PROFILES, surfaceIndexOf } from './regime';
import { buildingRoleProfile } from './roles';

export const STONE_SURFACE = surfaceIndexOf('stone');
export const COBBLE_SURFACE = surfaceIndexOf('cobble');
export const GRAVEL_SURFACE = surfaceIndexOf('gravel');

/**
 * The border laid against a paved surface: always the other stone, so a kerb or gutter reads as its
 * own course instead of dissolving into the street.
 */
export const borderSurfaceOf = (surface: number): number => {
  if (surface === surfaceIndexOf('asphalt') || surface === surfaceIndexOf('concrete')) {
    return surfaceIndexOf('concrete');
  }
  if (surface === STONE_SURFACE) return COBBLE_SURFACE;
  if (surface === COBBLE_SURFACE) return STONE_SURFACE;
  return surface === GRAVEL_SURFACE ? surfaceIndexOf('dirt') : GRAVEL_SURFACE;
};

/** What the square itself is paved with. */
export const plazaSurface = (village: PlannedVillage): number => {
  if (village.regime === 'modern_urban') return surfaceIndexOf('concrete');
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
  if (village.regime === 'modern_urban') return surfaceIndexOf('concrete');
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
};
