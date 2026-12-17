import { round2 } from '@ashfox/internal-contracts';
import type { WorldSourceUnit } from '../../project/world/contract';
import type { WorldCompiledSettlement, WorldCompiledZone } from './contract';
import { WorldReachTieredBins } from './spatialBins';
import { isPointInPlacement, type PlacementBox } from './footprint';
import { sampleVoxelColumnElevation } from './noise';
import { isWaterCell } from './walkability';

const spawnMargin = 0.5;

const indexObstacles = (settlements: readonly WorldCompiledSettlement[]) => {
  const safe = new WorldReachTieredBins<{ order: number; settlement: WorldCompiledSettlement }>(16);
  const placements = new WorldReachTieredBins<PlacementBox>(16);
  settlements.forEach((settlement, order) => {
    safe.add(settlement.at[0], settlement.at[1], settlement.safeZone, { order, settlement });
    for (const p of settlement.placements) {
      const reach = Math.hypot(p.footprint[0] / 2 + spawnMargin, p.footprint[1] / 2 + spawnMargin);
      placements.add(p.position[0], p.position[2], reach, p);
    }
  });
  return { safe, placements };
};

type Obstacles = ReturnType<typeof indexObstacles>;

const isSafeSpawnCoord = (
  wx: number,
  wz: number,
  danger: number,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  obstacles: Obstacles,
  gridSize: number,
  size: number,
  seaLevel: number,
): boolean => {
  const half = size * 0.5;
  if (Math.abs(wx) > half || Math.abs(wz) > half) return false;
  const gx = Math.max(0, Math.min(gridSize - 1, Math.round(((wx + half) / size) * (gridSize - 1))));
  const gz = Math.max(0, Math.min(gridSize - 1, Math.round(((wz + half) / size) * (gridSize - 1))));
  const idx = gz * gridSize + gx;
  if (isWaterCell(heights, waterLevel, seaLevel, idx)) return false;
  if (normals[idx * 3 + 1]! < 0.72) return false;
  if (
    danger > 0 &&
    obstacles.safe.someNear(
      wx,
      wz,
      0,
      ({ settlement: s }) => Math.hypot(wx - s.at[0], wz - s.at[1]) <= s.safeZone,
    )
  )
    return false;
  return !obstacles.placements.someNear(wx, wz, 0, (p) =>
    isPointInPlacement(p, wx, wz, spawnMargin),
  );
};

const findSafeZoneConflict = (
  { minX, minZ, maxX, maxZ }: WorldSourceUnit['zones'][number]['bounds'],
  danger: number,
  obstacles: Obstacles,
): string | undefined => {
  if (danger <= 0) return undefined;
  const candidates = obstacles.safe.spansFrom(0).flatMap((span) =>
    obstacles.safe.queryTier(span, {
      minX: minX - span,
      maxX: maxX + span,
      minZ: minZ - span,
      maxZ: maxZ + span,
    }),
  );
  for (const { settlement: s } of candidates.sort((a, b) => a.order - b.order)) {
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
  obstacles: Obstacles,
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
          obstacles,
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
  obstacles: Obstacles,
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
          obstacles,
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
  obstacles: Obstacles,
  gridSize: number,
  terrain: WorldSourceUnit['terrain'],
): WorldCompiledZone => {
  const patrols = groundZonePatrols(
    z.patrolRoutes,
    z.danger,
    heights,
    normals,
    waterLevel,
    obstacles,
    gridSize,
    terrain,
  );
  const safeZoneConflict = findSafeZoneConflict(z.bounds, z.danger, obstacles);
  const spawnPoints = collectZoneSpawnPoints(
    z.bounds,
    z.danger,
    heights,
    normals,
    waterLevel,
    obstacles,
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

const softenNeighborhoodAt = (
  px: number,
  pz: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  lockedPads: Uint8Array,
  roadMask: Float32Array,
  gridSize: number,
  half: number,
  cellSize: number,
): void => {
  const cx = Math.max(1, Math.min(gridSize - 2, Math.round((px + half) / cellSize)));
  const cz = Math.max(1, Math.min(gridSize - 2, Math.round((pz + half) / cellSize)));
  const center = heights[cz * gridSize + cx]!;
  for (let dz = -1; dz <= 1; dz += 1) {
    for (let dx = -1; dx <= 1; dx += 1) {
      const idx = (cz + dz) * gridSize + (cx + dx);
      if (lockedPads[idx] || roadMask[idx]! >= 0.25) continue;
      if (isWaterCell(heights, waterLevel, seaLevel, idx)) continue;
      const snap = Math.round(center);
      heights[idx] = Math.max(snap - 0.4, Math.min(snap + 0.4, heights[idx]!));
    }
  }
};

/** Softens explicit patrol waypoint neighborhoods slightly so integer quantization keeps slopes walkable. */
export const softenZonePatrolTerrains = (
  zones: WorldSourceUnit['zones'],
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  lockedPads: Uint8Array,
  roadMask: Float32Array,
  gridSize: number,
  size: number,
): void => {
  const half = size * 0.5;
  const cellSize = size / (gridSize - 1);
  for (const z of zones) {
    for (const route of z.patrolRoutes) {
      for (const [px, pz] of route) {
        softenNeighborhoodAt(
          px,
          pz,
          heights,
          waterLevel,
          seaLevel,
          lockedPads,
          roadMask,
          gridSize,
          half,
          cellSize,
        );
      }
    }
  }
};

/** Compiles gameplay zones with grounded patrol routes, safe-zone overlap checks, and spawn points. */
export const compileWorldZones = (
  source: WorldSourceUnit,
  heights: Float32Array,
  normals: Float32Array,
  waterLevel: Float32Array,
  settlements: readonly WorldCompiledSettlement[],
  gridSize: number,
): readonly WorldCompiledZone[] => {
  if (!source.zones.length) return [];
  const obstacles = indexObstacles(settlements);
  return source.zones.map((z) =>
    compileSingleZone(z, heights, normals, waterLevel, obstacles, gridSize, source.terrain),
  );
};
