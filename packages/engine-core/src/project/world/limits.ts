import type { WorldSettlementTier } from './contract';

/**
 * One authority for world build budgets. The parser rejects sources beyond them with a
 * `world.syntax` diagnostic, and the exporters size their meshes from the same formulas,
 * so a world that validates always fits the 512 MB build worker.
 */

/** Horizon macro mesh: one voxel column every `worldHorizonStep(size)` metres per axis. */
export const worldHorizonStep = (size: number): number =>
  Math.max(8, Math.min(16, Math.round(size / 32)));

/**
 * Horizon columns per axis that fit the build worker (measured: 128 per axis builds;
 * 256 per axis, a 31 MB horizon GLB, exhausts the 512 MB worker heap).
 */
export const WORLD_HORIZON_MAX_COLUMNS = 128;

export const WORLD_TERRAIN_SIZE_MIN = 64;

/** Largest `terrain size` whose horizon stays within `WORLD_HORIZON_MAX_COLUMNS` per axis. */
export const WORLD_TERRAIN_SIZE_MAX = WORLD_HORIZON_MAX_COLUMNS * worldHorizonStep(Infinity);

/** Settlement planning reach in metres. Its one-metre site lattice is clipped to the terrain. */
export const WORLD_SETTLEMENT_RADIUS_MAX = WORLD_TERRAIN_SIZE_MAX;

/** Cardinal kit dimensions cannot exceed a terrain side. Cap retained kit objects per world. */
export const WORLD_BRIDGE_MAX_DIMENSION = WORLD_TERRAIN_SIZE_MAX;
export const WORLD_BRIDGE_MAX_STAMPS = 65_536;
export const bridgeStampLimit = `at most ${WORLD_BRIDGE_MAX_STAMPS} bridge kit stamps per world`;

/**
 * Default settlement radius in metres per tier. Shared by source parsing (when `radius` is
 * omitted) and village street-graph planning (capping expanded urban reach).
 */
export const WORLD_SETTLEMENT_TIER_DEFAULT_RADIUS: Readonly<Record<WorldSettlementTier, number>> = {
  hamlet: 28,
  village: 38,
  town: 54,
  walled_city: 72,
  metropolis: 92,
};

/**
 * Heightfield samples per axis (`chunksPerAxis * chunk_quads + 1`). Every compile pass keeps
 * several per-sample arrays; 1025 per axis builds well inside the worker budget, 2049 does not.
 */
export const WORLD_GRID_MAX_SAMPLES = 1025;

/** Roads stay narrower than the smallest terrain. Count overlapping segment visits separately. */
export const WORLD_ROAD_MAX_WIDTH = WORLD_TERRAIN_SIZE_MIN / 2;
export const WORLD_ROAD_MAX_RASTER_CELLS = 16 * WORLD_GRID_MAX_SAMPLES ** 2;

/**
 * Authored `region` blocks per world. Field generation evaluates every region at every heightfield
 * sample, so this bounds that work to `WORLD_GRID_MAX_SAMPLES ** 2 * WORLD_MAX_REGIONS` landform
 * and climate evaluations. Measured at the full grid: 16 overlapping fully warped archipelagos, the
 * costliest landform, compile in about 32 s of CPU time, well inside the 300 s build timeout.
 */
export const WORLD_MAX_REGIONS = 16;

/**
 * Bound for every authored world height (elevations, sea level, ocean floor, landmarks, caves).
 * Riser geometry grows with height, so the bound also caps riser quads per column.
 */
export const WORLD_HEIGHT_LIMIT = 512;
export const withinWorldHeight = (value: number): boolean => Math.abs(value) <= WORLD_HEIGHT_LIMIT;

/** Reserve at most one full terrain layer of materialized foundation voxels per world. */
export const WORLD_MAX_FOUNDATION_BLOCKS = WORLD_GRID_MAX_SAMPLES ** 2;

/** Total 1m spline samples across a world's cave trunks and branches, including endpoints. */
export const WORLD_CAVE_MAX_SAMPLES = 16_384;

/** Two maximum grids of clipped portal and skylight visits, including overlaps. */
export const WORLD_CAVE_MAX_RASTER_CELLS = 2 * WORLD_GRID_MAX_SAMPLES ** 2;

/** LOD0 chunk column step: one voxel column per this many metres (owned here, used by meshing). */
export const computeWorldBaseStep = (size: number, chunkSize: number, gridSize: number): number => {
  const cellSize = size / Math.max(1, gridSize - 1);
  if (size <= WORLD_MAX_TERRAIN_COLUMNS || chunkSize <= 64 || cellSize <= 1) return 1;
  return Math.max(1, Math.round(cellSize));
};

/**
 * LOD0 terrain columns per axis (`size / computeWorldBaseStep`). Each chunk is meshed at three
 * LODs; 1024 columns per axis builds within the build timeout, 2048 does not.
 */
export const WORLD_MAX_TERRAIN_COLUMNS = 1024;

/** Target outer horizon radius (metres from world centre) for distant multi-ring terrain. */
const WORLD_HORIZON_OUTER_RADIUS_M = 2048;

/** Maximum outer horizon chunk rings per half-axis so the horizon GLB fits the build worker. */
const WORLD_HORIZON_OUTER_MAX_CHUNKS_HALF = 32;

/** Outer perimeter horizon half-extent (metres from world centre), aligned to `chunkSize`. */
export const worldHorizonOuterHalf = (size: number, chunkSize: number): number => {
  const cs = Math.max(1, chunkSize);
  const activeHalf = Math.max(1, Math.round((size * 0.5) / cs));
  const targetHalf = Math.ceil(WORLD_HORIZON_OUTER_RADIUS_M / cs);
  return Math.max(activeHalf + 4, Math.min(WORLD_HORIZON_OUTER_MAX_CHUNKS_HALF, targetHalf)) * cs;
};

// Two byte grids plus occupancy bits use about 68 MiB per 32M-cell volume.
// Leave room in the 512 MiB worker for the seam ring, LODs and mesh buffers.
export const WORLD_MAX_VOLUME_CELLS = 32 * 1024 ** 2;

/** Allow 32 full 1024² layers across all underground output grids, counting overlaps. */
export const WORLD_MAX_CUT_CELLS = 32 * WORLD_MAX_TERRAIN_COLUMNS ** 2;
export const subResolution = (chunkQuads: number) => Math.min(64, Math.max(8, chunkQuads));
interface ColumnGrid {
  readonly size: number;
  readonly chunkSize: number;
  readonly gridSize: number;
}
/** Nominal block size of every exported chunk LOD, finest first: the base step doubled per level. */
export const chunkLodBlockSizes = (hf: ColumnGrid): readonly number[] => {
  const base = computeWorldBaseStep(hf.size, hf.chunkSize, hf.gridSize);
  return [base, base * 2, base * 4];
};

/**
 * Real mesh step of every exported chunk LOD, finest first: the nominal block size fitted to a
 * whole number of columns per chunk exactly as `buildVoxelRegionMesh` does.
 */
export const chunkLodSteps = (hf: ColumnGrid): readonly number[] =>
  chunkLodBlockSizes(hf).map((step) => hf.chunkSize / Math.max(1, Math.round(hf.chunkSize / step)));
