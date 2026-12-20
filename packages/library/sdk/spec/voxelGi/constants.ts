/**
 * Shared leaf constants, tier config, and indexing helpers for Voxel GI.
 * Imported by both `lpvSolver.ts` and `index.ts` so the spec stays acyclic.
 */

export const VOXEL_GI_SCHEMA_VERSION = 1;

export type VoxelGiTier = 'balanced' | 'high' | 'ultra';

export interface VoxelGiTierConfig {
  readonly enabled: boolean;
  readonly propagationIterations: number;
  readonly dirtyBricksPerFrame: number;
  readonly maxBricks: number;
  readonly atlasCols: number;
  readonly atlasRows: number;
  readonly bounces: number;
  readonly coneSteps: number;
}

export const VOXEL_GI_BRICK_CORE = 8;
export const VOXEL_GI_BRICK_HALO = 1;
export const VOXEL_GI_BRICK_STRIDE = VOXEL_GI_BRICK_CORE + VOXEL_GI_BRICK_HALO * 2;
export const VOXEL_GI_CELL_COUNT =
  VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE;

/**
 * Bounded 3D resident radiance & opacity volume dimensions (in world-aligned brick cores).
 * `8 x 4 x 8` bricks = `64 x 32 x 64` voxels at mip 0, reducing through 5 power-of-two mips
 * down to `4 x 2 x 4`. Total RGBA16F/RGBA8 GPU footprint stays strictly under 8 MiB.
 */
export const VOXEL_GI_VOL_BRICKS_X = 8;
export const VOXEL_GI_VOL_BRICKS_Y = 4;
export const VOXEL_GI_VOL_BRICKS_Z = 8;
export const VOXEL_GI_VOL_WIDTH = VOXEL_GI_VOL_BRICKS_X * VOXEL_GI_BRICK_CORE;
export const VOXEL_GI_VOL_HEIGHT = VOXEL_GI_VOL_BRICKS_Y * VOXEL_GI_BRICK_CORE;
export const VOXEL_GI_VOL_DEPTH = VOXEL_GI_VOL_BRICKS_Z * VOXEL_GI_BRICK_CORE;
export const VOXEL_GI_VOL_MIP_LEVELS = 5;
export const VOXEL_GI_VOL_BYTE_CEILING = 8 * 1024 * 1024;
export const VOXEL_GI_MAX_RADIANCE = 64;
export const VOXEL_GI_BOUNCE_REFLECT = 0.78;
export const VOXEL_GI_MIN_BOUNCE_ALBEDO = 0.04;
export const VOXEL_GI_MAX_BOUNCE_ALBEDO = 0.85;
export const VOXEL_GI_MAX_BOUNCES = 4;

/** Supported GPU volume formats in priority order (mobile disables volume allocation entirely). */
export const VOXEL_GI_SUPPORTED_FORMATS = Object.freeze([
  'rgba16f-3d',
  'rgba8-3d-fallback',
  'disabled',
] as const);
export type VoxelGiVolumeFormat = (typeof VOXEL_GI_SUPPORTED_FORMATS)[number];

/**
 * 2D tiled slice atlas dimensions for WebGL2 consumer binding (`uAshfoxGiPacked`, 1 sampler).
 * Each brick occupies `100 x 10` texels (10 Y-slices stacked horizontally by X); 8x8 bricks fit
 * in `800 x 80` = 64,000 texels (~0.5 MiB per RGBA16F output slice).
 */
export const VOXEL_GI_SLICE_WIDTH = VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE;
export const VOXEL_GI_SLICE_HEIGHT = VOXEL_GI_BRICK_STRIDE;
export const VOXEL_GI_ATLAS_COLS = 8;
export const VOXEL_GI_ATLAS_ROWS = 8;
export const VOXEL_GI_ATLAS_WIDTH = VOXEL_GI_ATLAS_COLS * VOXEL_GI_SLICE_WIDTH;
export const VOXEL_GI_ATLAS_HEIGHT = VOXEL_GI_ATLAS_ROWS * VOXEL_GI_SLICE_HEIGHT;

const tierCfg = (
  propagationIterations: number,
  dirtyBricksPerFrame: number,
  bounces: number,
  coneSteps: number,
): VoxelGiTierConfig =>
  Object.freeze({
    enabled: true,
    propagationIterations,
    dirtyBricksPerFrame,
    maxBricks: 64,
    atlasCols: VOXEL_GI_ATLAS_COLS,
    atlasRows: VOXEL_GI_ATLAS_ROWS,
    bounces,
    coneSteps,
  });

export const VOXEL_GI_TIERS: Readonly<Record<VoxelGiTier, VoxelGiTierConfig>> = Object.freeze({
  balanced: tierCfg(2, 4, 1, 8),
  high: tierCfg(3, 8, 2, 12),
  ultra: tierCfg(4, 16, 3, 16),
});

export interface VoxelGiSample {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly skyVisibility: number;
  readonly valid: boolean;
}

export const VOXEL_GI_NEUTRAL_SAMPLE: VoxelGiSample = Object.freeze({
  r: 0,
  g: 0,
  b: 0,
  skyVisibility: 1,
  valid: false,
});

/** Canonical brick key safe for negative integer chunk coordinates (no sign collisions). */
export const voxelGiBrickKey = (cx: number, cy: number, cz: number): string =>
  `${Math.trunc(cx)}:${Math.trunc(cy)}:${Math.trunc(cz)}`;

/** Euclidean cell index inside a padded `10 x 10 x 10` brick (`px, py, pz` in `[0, 9]`). */
export const voxelGiCellIndex = (px: number, py: number, pz: number): number =>
  (pz * VOXEL_GI_BRICK_STRIDE + px) * VOXEL_GI_BRICK_STRIDE + py;

export const VOXEL_GI_DIRS6: readonly (readonly [number, number, number])[] = [
  [1, 0, 0],
  [-1, 0, 0],
  [0, 1, 0],
  [0, -1, 0],
  [0, 0, 1],
  [0, 0, -1],
];
