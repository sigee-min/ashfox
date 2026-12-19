/**
 * Canonical engine-agnostic Voxel GI & connected-canopy specification (Track A, #3047).
 * Shared across engine-core, Three.js, Godot 4 and Unity 6 with zero special-case branches.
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
}

export const VOXEL_GI_BRICK_CORE = 8;
export const VOXEL_GI_BRICK_HALO = 1;
export const VOXEL_GI_BRICK_STRIDE = VOXEL_GI_BRICK_CORE + VOXEL_GI_BRICK_HALO * 2;
export const VOXEL_GI_CELL_COUNT =
  VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE;

/**
 * 2D tiled slice atlas dimensions for WebGL2 renderable RGBA16F (and native RGBAH / ARGBHalf).
 * Each brick occupies `100 x 10` texels (10 Y-slices stacked horizontally by X); 8x8 bricks fit
 * in `800 x 80` = 64,000 texels (~0.5 MiB per RGBA16F slice). Zero texImage3D needed.
 */
export const VOXEL_GI_SLICE_WIDTH = VOXEL_GI_BRICK_STRIDE * VOXEL_GI_BRICK_STRIDE;
export const VOXEL_GI_SLICE_HEIGHT = VOXEL_GI_BRICK_STRIDE;
export const VOXEL_GI_ATLAS_COLS = 8;
export const VOXEL_GI_ATLAS_ROWS = 8;
export const VOXEL_GI_ATLAS_WIDTH = VOXEL_GI_ATLAS_COLS * VOXEL_GI_SLICE_WIDTH;
export const VOXEL_GI_ATLAS_HEIGHT = VOXEL_GI_ATLAS_ROWS * VOXEL_GI_SLICE_HEIGHT;

export const VOXEL_GI_TIERS: Readonly<Record<VoxelGiTier, VoxelGiTierConfig>> = Object.freeze({
  balanced: Object.freeze({
    enabled: true,
    propagationIterations: 2,
    dirtyBricksPerFrame: 4,
    maxBricks: 64,
    atlasCols: VOXEL_GI_ATLAS_COLS,
    atlasRows: VOXEL_GI_ATLAS_ROWS,
  }),
  high: Object.freeze({
    enabled: true,
    propagationIterations: 3,
    dirtyBricksPerFrame: 8,
    maxBricks: 64,
    atlasCols: VOXEL_GI_ATLAS_COLS,
    atlasRows: VOXEL_GI_ATLAS_ROWS,
  }),
  ultra: Object.freeze({
    enabled: true,
    propagationIterations: 4,
    dirtyBricksPerFrame: 16,
    maxBricks: 64,
    atlasCols: VOXEL_GI_ATLAS_COLS,
    atlasRows: VOXEL_GI_ATLAS_ROWS,
  }),
});

export interface VoxelGiChunkMeta {
  readonly schemaVersion: typeof VOXEL_GI_SCHEMA_VERSION;
  readonly cx: number;
  readonly cz: number;
  readonly cellScaleM: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly valid: boolean;
  readonly brickCore: number;
  readonly brickHalo: number;
  readonly staticBounceExcluded: boolean;
}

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

/** Atlas texel coordinates for a padded brick cell `(px, py, pz)` in slot `slotIndex`. */
export const voxelGiAtlasTexel = (
  slotIndex: number,
  px: number,
  py: number,
  pz: number,
): readonly [number, number] => {
  const col = slotIndex % VOXEL_GI_ATLAS_COLS;
  const row = Math.floor(slotIndex / VOXEL_GI_ATLAS_COLS);
  const tx = col * VOXEL_GI_SLICE_WIDTH + py * VOXEL_GI_BRICK_STRIDE + px;
  const ty = row * VOXEL_GI_SLICE_HEIGHT + pz;
  return [tx, ty];
};

const SUBVOXEL_KIND_COVERAGE: Readonly<Record<string, number>> = Object.freeze({
  slab: 0.5,
  stair: 0.75,
  wall: 0.375,
  fence: 0.125,
  pane: 0.0625,
  door: 0.1875,
  trapdoor: 0.1875,
  lantern: 0.15,
  carpet: 0.0625,
  vine: 0.08,
  curb: 0.35,
  drain: 0.25,
});

export interface SubVoxelBoxLike {
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
}

/**
 * Physical subvoxel occupancy fraction in `[0, 1]` derived from subvoxel kind and actual
 * box geometry when present (used for opacity and sky visibility inside GI bricks).
 */
export const subVoxelCoverage = (
  kind: string,
  boxes?: readonly SubVoxelBoxLike[],
  curbHeightM?: number,
): number => {
  if (kind === 'boxes' && boxes && boxes.length > 0) {
    let volume = 0;
    for (let i = 0; i < boxes.length; i += 1) {
      const box = boxes[i]!;
      const dx = Math.max(0, box.to[0] - box.from[0]);
      const dy = Math.max(0, box.to[1] - box.from[1]);
      const dz = Math.max(0, box.to[2] - box.from[2]);
      volume += dx * dy * dz;
    }
    return Math.min(1, Math.max(0, volume));
  }
  if (kind === 'curb' && curbHeightM !== undefined && Number.isFinite(curbHeightM)) {
    return Math.min(1, Math.max(0, curbHeightM));
  }
  return SUBVOXEL_KIND_COVERAGE[kind] ?? 0;
};

const isFiniteVec3 = (v: readonly [number, number, number]): boolean =>
  Number.isFinite(v[0]) && Number.isFinite(v[1]) && Number.isFinite(v[2]);

/** Fail-closed validation for chunk GI metadata. */
export const validateVoxelGiChunkMeta = (meta: VoxelGiChunkMeta): string | null => {
  if (meta.schemaVersion !== VOXEL_GI_SCHEMA_VERSION) {
    return `Unsupported voxelGi schemaVersion: ${meta.schemaVersion}`;
  }
  if (!Number.isInteger(meta.cx) || !Number.isInteger(meta.cz)) {
    return 'voxelGi chunk coordinates must be integers';
  }
  if (!Number.isFinite(meta.cellScaleM) || meta.cellScaleM <= 0) {
    return `voxelGi cellScaleM must be positive finite, got ${meta.cellScaleM}`;
  }
  if (!isFiniteVec3(meta.boundsMin) || !isFiniteVec3(meta.boundsMax)) {
    return 'voxelGi bounds must be finite vec3 values';
  }
  for (let i = 0; i < 3; i += 1) {
    if (meta.boundsMax[i]! < meta.boundsMin[i]!) {
      return `voxelGi boundsMax[${i}] < boundsMin[${i}]`;
    }
  }
  if (meta.brickCore !== VOXEL_GI_BRICK_CORE || meta.brickHalo !== VOXEL_GI_BRICK_HALO) {
    return 'voxelGi brick dimensions mismatch canonical spec';
  }
  return null;
};

export * from './lpvSolver';
export * from './foliage';
