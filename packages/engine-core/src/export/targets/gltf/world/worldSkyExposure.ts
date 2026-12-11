import type { WorldProduct } from '../../../../compiler/world/contract';
import type { GreedyMeshBuffers } from './worldBuffer';
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import { bakeShelterRoofs } from './worldShelter';
import { caveMaskCeilingAt, collectCaveMaskSegments } from './worldSkyLight';

/**
 * Above-ground sky exposure (rain/dry mask) baked from the finalized chunk volume.
 *
 * A cell is exposed when no solid voxel (leaves are not in `layers`) and no sheltering
 * sub-voxel (`worldShelter.ts`, halo included) sits anywhere above it in its column, and it is
 * outside the cave mask. Sheltered cells are bone dry unless they sit one voxel inside an open
 * eave or doorway, where they receive a fixed damp level; two or more voxels indoors and every
 * cave cell stay strictly dry. Levels are 3-bit (`0..SKY_EXPOSURE_MAX`) so they pack into the
 * greedy merge key and never merge dry interior faces with wet outdoor faces.
 */
export const SKY_EXPOSURE_MAX = 7;
/** One voxel inside an eave/portal: `2 / 7 ≈ 0.29`. */
export const SKY_EXPOSURE_EAVE = 2;

/** Volume and field of a wider build whose core covers the columns beyond this chunk's halo. */
export interface SkyExposureSeamRing {
  readonly vol: ChunkVoxelVolume;
  readonly field: SkyExposureField;
  /** Added to a chunk-local column to address the same column in `vol`. */
  readonly offset: number;
}

/** Per padded `(pz * stride + px)` column: roof height and cave-mask top, `-1` when absent. */
export interface SkyExposureField {
  readonly stride: number;
  readonly height: number;
  readonly roofs: Int32Array;
  readonly caveTops: Int32Array | null;
  /** Lazily resolves real neighbor occupancy for eave lookups beyond the halo. */
  readonly seamRing?: () => SkyExposureSeamRing;
}

const columnRoof = (vol: ChunkVoxelVolume, col: number): number => {
  const base = col * vol.height;
  for (let ly = vol.height - 1; ly >= 0; ly -= 1) {
    if (vol.layers[base + ly] !== 0) return ly;
  }
  return -1;
};

const bakeCaveTops = (vol: ChunkVoxelVolume, product: WorldProduct): Int32Array | null => {
  if (product.caves.length === 0) return null;
  const x0 = vol.originX - vol.stepM;
  const z0 = vol.originZ - vol.stepM;
  const span = vol.stride * vol.stepM;
  const segments = collectCaveMaskSegments(product.caves, x0, x0 + span, z0, z0 + span);
  if (segments.length === 0) return null;
  const tops = new Int32Array(vol.stride * vol.stride);
  for (let pz = 0; pz < vol.stride; pz += 1) {
    for (let px = 0; px < vol.stride; px += 1) {
      const ceiling = caveMaskCeilingAt(
        segments,
        x0 + (px + 0.5) * vol.stepM,
        z0 + (pz + 0.5) * vol.stepM,
      );
      // A cell is masked when its center `minY + (ly + 0.5) * stepY` lies at or below the ceiling.
      const top = Math.floor((ceiling - vol.minY) / vol.stepY - 0.5);
      tops[pz * vol.stride + px] = Number.isFinite(top) ? Math.min(top, vol.height - 1) : -1;
    }
  }
  return tops;
};

/**
 * Bakes column roof heights and the cave mask after terrain, architecture, curbs, and trees are
 * stamped, from the final solid and sub-voxel occupancy.
 */
export const bakeSkyExposureField = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  seamRing?: () => SkyExposureSeamRing,
): SkyExposureField => {
  const roofs = bakeShelterRoofs(vol);
  for (let col = 0; col < roofs.length; col += 1) {
    roofs[col] = Math.max(columnRoof(vol, col), roofs[col]!);
  }
  const caveTops = bakeCaveTops(vol, product);
  return { stride: vol.stride, height: vol.height, roofs, caveTops, ...(seamRing && { seamRing }) };
};

/** Memoizes a seam ring builder so at most one wider volume is built per chunk. */
export const lazySeamRing = (build: () => SkyExposureSeamRing): (() => SkyExposureSeamRing) => {
  let ring: SkyExposureSeamRing | undefined;
  return () => (ring ??= build());
};

const inPadded = (field: SkyExposureField, cx: number, cz: number): boolean =>
  cx >= -1 && cx < field.stride - 1 && cz >= -1 && cz < field.stride - 1;

const isCaved = (field: SkyExposureField, cx: number, ly: number, cz: number): boolean =>
  field.caveTops !== null && ly <= field.caveTops[(cz + 1) * field.stride + cx + 1]!;

/** Open sky above `(cx, ly, cz)` within the padded area: nothing roofs it and it is not cave. */
const cellOpen = (field: SkyExposureField, cx: number, ly: number, cz: number): boolean => {
  if (ly >= field.height) return true;
  if (ly < 0) return false;
  return ly > field.roofs[(cz + 1) * field.stride + cx + 1]! && !isCaved(field, cx, ly, cz);
};

/** Air at `(cx, ly, cz)` that sees the sky, read from the seam ring beyond the halo. */
const neighborOpenAir = (
  vol: ChunkVoxelVolume,
  field: SkyExposureField,
  cx: number,
  ly: number,
  cz: number,
): boolean => {
  if (inPadded(field, cx, cz)) {
    return getLayerLocal(vol, cx, ly, cz) < 0 && cellOpen(field, cx, ly, cz);
  }
  const ring = field.seamRing?.();
  if (!ring) return false;
  const [rx, rz] = [cx + ring.offset, cz + ring.offset];
  if (!inPadded(ring.field, rx, rz)) return false;
  return getLayerLocal(ring.vol, rx, ly, rz) < 0 && cellOpen(ring.field, rx, ly, rz);
};

const EAVE_NEIGHBORS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];
const NEAR_THEN_FAR = [true, false] as const;

/**
 * Exposure level of the air cell `(ax, ay, az)` (chunk-local, halo at `-1` / `n`) that a face
 * looks into: `SKY_EXPOSURE_MAX` under open sky, `SKY_EXPOSURE_EAVE` one voxel inside an open
 * horizontal neighbor that sees the sky, otherwise `0`. Cave cells are always `0`.
 */
export const airCellSkyExposure = (
  vol: ChunkVoxelVolume,
  field: SkyExposureField,
  ax: number,
  ay: number,
  az: number,
): number => {
  if (!inPadded(field, ax, az)) return 0;
  if (cellOpen(field, ax, ay, az)) return SKY_EXPOSURE_MAX;
  if (ay < 0 || isCaved(field, ax, ay, az)) return 0;
  // In-halo neighbors first: the seam ring is built only when no nearer neighbor is open.
  for (const nearPass of NEAR_THEN_FAR) {
    for (const [dx, dz] of EAVE_NEIGHBORS) {
      const [nx, nz] = [ax + dx, az + dz];
      if (inPadded(field, nx, nz) !== nearPass) continue;
      if (neighborOpenAir(vol, field, nx, ay, nz)) return SKY_EXPOSURE_EAVE;
    }
  }
  return 0;
};

/** Exposure in `[0, 1]` of the air a face looks into, from its center and outward normal. */
export type FaceExposureSampler = (
  center: readonly [number, number, number],
  normal: readonly [number, number, number],
) => number;

/** Exposure in `[0, 1]` of the air cell holding the world point `(wx, wy, wz)`. */
export type PointExposureSampler = (wx: number, wy: number, wz: number) => number;

const pointSkyExposure = (
  vol: ChunkVoxelVolume,
  field: SkyExposureField,
  wx: number,
  wy: number,
  wz: number,
): number =>
  airCellSkyExposure(
    vol,
    field,
    Math.floor((wx - vol.originX) / vol.stepM),
    Math.floor((wy - vol.minY) / vol.stepY),
    Math.floor((wz - vol.originZ) / vol.stepM),
  ) / SKY_EXPOSURE_MAX;

/** Point sky-exposure sampler in `[0, 1]` backed by a chunk's baked `SkyExposureField`. */
export const pointSkyExposureSampler =
  (vol: ChunkVoxelVolume, field: SkyExposureField): PointExposureSampler =>
  (wx, wy, wz) =>
    pointSkyExposure(vol, field, wx, wy, wz);

/** Samples the air half a voxel off a face center, the cell that face looks into. */
export const faceSkyExposureSampler =
  (vol: ChunkVoxelVolume, field: SkyExposureField): FaceExposureSampler =>
  (center, normal) =>
    pointSkyExposure(
      vol,
      field,
      center[0] + normal[0] * 0.5 * vol.stepM,
      center[1] + normal[1] * 0.5 * vol.stepY,
      center[2] + normal[2] * 0.5 * vol.stepM,
    );

/** Allocates empty chunk water mesh buffers (including optional sky-exposure channel). */
export const createWaterMeshBuffers = (withSkyExposure: boolean): GreedyMeshBuffers => ({
  positions: [],
  normals: [],
  uvs: [],
  uv1: [],
  depth: [],
  cascade: [],
  skyAccess: [],
  ...(withSkyExposure ? { skyExposure: [] } : {}),
  colors: [],
  skipColors: true,
  indices: [],
});

/** Populates per-vertex sky exposure on a finalized chunk water buffer from the chunk exposure field. */
export const fillWaterSkyExposure = (
  buf: GreedyMeshBuffers,
  skyExposureSampler: PointExposureSampler | undefined,
): void => {
  if (!skyExposureSampler || !buf.skyExposure) return;
  const vCount = buf.positions.length / 3;
  for (let v = 0; v < vCount; v += 1) {
    const i3 = v * 3;
    const sampled = skyExposureSampler(
      buf.positions[i3]!,
      buf.positions[i3 + 1]! + 0.15,
      buf.positions[i3 + 2]!,
    );
    const sub = buf.skyAccess && buf.skyAccess.length > v && buf.skyAccess[v]! < 0.999;
    buf.skyExposure.push(sub ? 0 : Math.min(1, Math.max(0, sampled)));
  }
};
