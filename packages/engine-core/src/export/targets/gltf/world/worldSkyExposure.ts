import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';

/**
 * Above-ground sky exposure (rain/dry mask) baked from the finalized chunk volume.
 *
 * A cell is exposed when no solid voxel (leaves are not in `layers`) and no sheltering
 * sub-voxel (`worldShelter.ts`, halo included) sits anywhere above it in its column. Sheltered cells are bone dry unless they sit
 * one voxel inside an open eave or doorway, where they receive a fixed damp level; two or more
 * voxels indoors stay strictly dry. Levels are 3-bit (`0..SKY_EXPOSURE_MAX`) so they pack into
 * the greedy merge key and never merge dry interior faces with wet outdoor faces.
 */
export const SKY_EXPOSURE_MAX = 7;
/** One voxel inside an eave/portal: `2 / 7 ≈ 0.29`. */
export const SKY_EXPOSURE_EAVE = 2;

/** Highest sheltering `ly` per padded `(pz * stride + px)` column, `-1` for open sky. */
export interface SkyExposureField {
  readonly stride: number;
  readonly height: number;
  readonly roofs: Int32Array;
}

const columnRoof = (vol: ChunkVoxelVolume, col: number): number => {
  const base = col * vol.height;
  for (let ly = vol.height - 1; ly >= 0; ly -= 1) {
    if (vol.layers[base + ly] !== 0) return ly;
  }
  return -1;
};

/** Bakes column roof heights after terrain, architecture, curbs, and trees are stamped. */
export const bakeSkyExposureField = (vol: ChunkVoxelVolume): SkyExposureField => {
  const roofs = new Int32Array(vol.stride * vol.stride);
  for (let col = 0; col < roofs.length; col += 1) {
    roofs[col] = Math.max(columnRoof(vol, col), vol.shelterRoofs[col]!);
  }
  return { stride: vol.stride, height: vol.height, roofs };
};

const clampPad = (field: SkyExposureField, p: number): number =>
  Math.max(0, Math.min(field.stride - 1, p));

const cellExposed = (field: SkyExposureField, px: number, ly: number, pz: number): boolean => {
  if (ly >= field.height) return true;
  if (ly < 0) return false;
  return ly > field.roofs[clampPad(field, pz) * field.stride + clampPad(field, px)]!;
};

const EAVE_NEIGHBORS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/**
 * Exposure level of the air cell `(ax, ay, az)` (chunk-local, halo at `-1` / `n`) that a face
 * looks into: `SKY_EXPOSURE_MAX` under open sky, `SKY_EXPOSURE_EAVE` one voxel inside an open
 * horizontal neighbor that sees the sky, otherwise `0`.
 */
export const airCellSkyExposure = (
  vol: ChunkVoxelVolume,
  field: SkyExposureField,
  ax: number,
  ay: number,
  az: number,
): number => {
  if (cellExposed(field, ax + 1, ay, az + 1)) return SKY_EXPOSURE_MAX;
  for (const [dx, dz] of EAVE_NEIGHBORS) {
    const [nx, nz] = [ax + dx, az + dz];
    if (getLayerLocal(vol, nx, ay, nz) < 0 && cellExposed(field, nx + 1, ay, nz + 1))
      return SKY_EXPOSURE_EAVE;
  }
  return 0;
};
