import { round2 } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import type { WorldCompiledSettlement, WorldCompiledZone } from './contract';
import { createRng, sampleVoxelColumnElevation } from './noise';

export interface RolledEncounter {
  readonly model: string;
  readonly count: number;
  readonly position: readonly [number, number, number];
}

const isSafeSpawnCoord = (
  wx: number,
  wz: number,
  danger: number,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  size: number,
  seaLevel: number,
): boolean => {
  const half = size * 0.5;
  if (Math.abs(wx) > half || Math.abs(wz) > half) return false;
  const gx = Math.max(0, Math.min(gridSize - 1, Math.round(((wx + half) / size) * (gridSize - 1))));
  const gz = Math.max(0, Math.min(gridSize - 1, Math.round(((wz + half) / size) * (gridSize - 1))));
  const idx = gz * gridSize + gx;
  if (heights[idx]! <= seaLevel || waterLevel[idx]! >= heights[idx]! + 0.05) return false;
  if (normals[idx * 3 + 1]! < 0.72) return false;
  for (const s of settlements) {
    if (danger > 0 && Math.hypot(wx - s.at[0], wz - s.at[1]) <= s.safeZone) return false;
    for (const p of s.placements) {
      if (
        Math.abs(wx - p.position[0]) <= p.footprint[0] * 0.5 + 0.5 &&
        Math.abs(wz - p.position[2]) <= p.footprint[1] * 0.5 + 0.5
      ) {
        return false;
      }
    }
  }
  return true;
};

const findSafeZoneConflict = (
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  danger: number,
  settlements: readonly WorldCompiledSettlement[],
): string | undefined => {
  if (danger <= 0) return undefined;
  for (const s of settlements) {
    const cx = Math.max(minX, Math.min(maxX, s.at[0]));
    const cz = Math.max(minZ, Math.min(maxZ, s.at[1]));
    if (Math.hypot(cx - s.at[0], cz - s.at[1]) <= s.safeZone) return s.name;
  }
  return undefined;
};

const collectZoneSpawnPoints = (
  zoneBounds: WorldSourceUnit['zones'][number]['bounds'],
  danger: number,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  terrain: WorldSourceUnit['terrain'],
): readonly (readonly [number, number, number])[] => {
  const { size, chunkSize, seaLevel } = terrain;
  const pts: (readonly [number, number, number])[] = [];
  const stepX = Math.max(4, (zoneBounds.maxX - zoneBounds.minX) / 5);
  const stepZ = Math.max(4, (zoneBounds.maxZ - zoneBounds.minZ) / 5);
  for (let z = zoneBounds.minZ + stepZ * 0.5; z < zoneBounds.maxZ; z += stepZ) {
    for (let x = zoneBounds.minX + stepX * 0.5; x < zoneBounds.maxX; x += stepX) {
      if (
        isSafeSpawnCoord(
          x,
          z,
          danger,
          heights,
          normals,
          waterLevel,
          settlements,
          gridSize,
          size,
          seaLevel,
        )
      ) {
        const y = sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, x, z);
        pts.push([round2(x), round2(y), round2(z)]);
      }
    }
  }
  return pts;
};

const groundZonePatrols = (
  routes: WorldSourceUnit['zones'][number]['patrolRoutes'],
  danger: number,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  terrain: WorldSourceUnit['terrain'],
) => {
  const { size, chunkSize, seaLevel } = terrain;
  let unwalkable = 0;
  const grounded = routes.map((route) =>
    route.map(([px, pz]) => {
      if (
        !isSafeSpawnCoord(
          px,
          pz,
          danger,
          heights,
          normals,
          waterLevel,
          settlements,
          gridSize,
          size,
          seaLevel,
        )
      ) {
        unwalkable += 1;
      }
      const y = sampleVoxelColumnElevation(heights, gridSize, size, chunkSize, px, pz);
      return [round2(px), round2(y), round2(pz)] as const;
    }),
  );
  return { patrolRoutes: grounded, unwalkablePatrolPoints: unwalkable };
};

const compileSingleZone = (
  z: WorldSourceUnit['zones'][number],
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
  terrain: WorldSourceUnit['terrain'],
): WorldCompiledZone => {
  const patrols = groundZonePatrols(
    z.patrolRoutes,
    z.danger,
    heights,
    normals,
    waterLevel,
    settlements,
    gridSize,
    terrain,
  );
  const safeZoneConflict = findSafeZoneConflict(
    z.bounds.minX,
    z.bounds.minZ,
    z.bounds.maxX,
    z.bounds.maxZ,
    z.danger,
    settlements,
  );
  const spawnPoints = collectZoneSpawnPoints(
    z.bounds,
    z.danger,
    heights,
    normals,
    waterLevel,
    settlements,
    gridSize,
    terrain,
  );
  return {
    name: z.name,
    kind: z.kind,
    bounds: z.bounds,
    danger: z.danger,
    ...(safeZoneConflict ? { safeZoneConflict } : {}),
    patrolRoutes: patrols.patrolRoutes,
    unwalkablePatrolPoints: patrols.unwalkablePatrolPoints,
    spawnPoints,
    ...(z.encounter ? { encounter: z.encounter } : {}),
  };
};

/** Compiles gameplay zones with grounded patrol routes, safe-zone overlap checks, and spawn points. */
export const compileWorldZones = (
  source: WorldSourceUnit,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
): readonly WorldCompiledZone[] =>
  source.zones.map((z) =>
    compileSingleZone(z, heights, normals, waterLevel, settlements, gridSize, source.terrain),
  );

/** Deterministic weighted encounter roll honoring `day` / `night` filter and grounded spawn points. */
export const rollZoneEncounter = (
  zone: WorldCompiledZone,
  seed: number,
  timeOfDay: 'day' | 'night',
): RolledEncounter | null => {
  if (!zone.encounter || zone.encounter.entries.length === 0 || zone.spawnPoints.length === 0) {
    return null;
  }
  const eligible = zone.encounter.entries.filter((e) => e.time === 'any' || e.time === timeOfDay);
  if (eligible.length === 0) return null;
  const rng = createRng(seed + zone.name.length * 131);
  const totalWeight = eligible.reduce((sum, e) => sum + e.weight, 0);
  let pick = rng() * totalWeight;
  let chosen = eligible[eligible.length - 1]!;
  for (const e of eligible) {
    pick -= e.weight;
    if (pick <= 0) {
      chosen = e;
      break;
    }
  }
  const rawCount = chosen.countMin + Math.floor(rng() * (chosen.countMax - chosen.countMin + 1));
  const count = Math.min(zone.encounter.maxActive, chosen.crowd ?? rawCount);
  const pos = zone.spawnPoints[Math.floor(rng() * zone.spawnPoints.length)]!;
  return { model: chosen.model, count, position: pos };
};
