/** Contact occlusion queries over the chunk voxel volume and world columns. */
import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  getLayerLocal,
  voxelIndex,
  type ChunkVoxelVolume,
  type SubVoxelEntry,
  type SubVoxelKind,
} from './worldChunkVolume';
import { aoQuadUv1 } from './worldTerrainAo';
import { isWetColumn, lodColumnCentre, sampleVoxelColumnWater } from './worldColumns';

/** Per-corner contact visibility sampler in physical metres for opaque quads. */
export type CornerAoSampler = (
  px: number,
  py: number,
  pz: number,
  normal: readonly [number, number, number],
) => number;

/** True when a sub-voxel kind represents solid opaque mass that casts contact occlusion. */
const isSolidSubKind = (kind: SubVoxelKind): boolean =>
  kind === 'slab' || kind === 'stair' || kind === 'wall' || kind === 'curb' || kind === 'drain';

/** True when full voxel cell `(x, y, z)` carries opaque, non-emissive, non-transmissive AO geometry. */
export const isSolidAoVoxel = (vol: ChunkVoxelVolume, x: number, y: number, z: number): boolean => {
  const layer = getLayerLocal(vol, x, y, z);
  if (layer < 0) return false;
  if (vol.surface.traits[layer]?.paneLod !== undefined) return false;
  if (vol.lightEmitters.size > 0 && y >= 0 && y < vol.height) {
    if (vol.lightEmitters.has(voxelIndex(vol, x + 1, y, z + 1))) return false;
  }
  return true;
};

/** True when local cell `(x, y, z)` holds a solid opaque sub-voxel (including padded halo cells). */
export const hasSolidSubAt = (vol: ChunkVoxelVolume, x: number, y: number, z: number): boolean => {
  if (y < 0 || y >= vol.height) return false;
  if (x >= 0 && x < vol.n && z >= 0 && z < vol.n) {
    const idx = vol.subMap.get((z * vol.n + x) * vol.height + y);
    return idx !== undefined && isSolidSubKind(vol.subVoxels[idx]!.kind);
  }
  const px = x + 1;
  const pz = z + 1;
  if (px < 0 || px >= vol.stride || pz < 0 || pz >= vol.stride) return false;
  const kind = vol.haloSubKinds.get(voxelIndex(vol, px, y, pz));
  return kind !== undefined && isSolidSubKind(kind);
};

/** Returns the solid sub-voxel entry (in-chunk) or kind (halo) at `(x, y, z)` with zero allocation. */
export const solidSubAt = (
  vol: ChunkVoxelVolume,
  x: number,
  y: number,
  z: number,
  subGrid: ReadonlyMap<number, SubVoxelEntry>,
): SubVoxelEntry | SubVoxelKind | undefined => {
  if (y < 0 || y >= vol.height) return undefined;
  if (x >= 0 && x < vol.n && z >= 0 && z < vol.n) {
    const entry = subGrid.get((z * vol.n + x) * vol.height + y);
    return entry && isSolidSubKind(entry.kind) ? entry : undefined;
  }
  const px = x + 1;
  const pz = z + 1;
  if (px < 0 || px >= vol.stride || pz < 0 || pz >= vol.stride) return undefined;
  const kind = vol.haloSubKinds.get(voxelIndex(vol, px, y, pz));
  return kind !== undefined && isSolidSubKind(kind) ? kind : undefined;
};

const ACTIVE_CHUNK_VOL = new WeakMap<WorldProduct, ChunkVoxelVolume>();

/** Records the active chunk volume for trim contact AO lookups without creating module cycles. */
export const registerActiveChunkVolume = (product: WorldProduct, vol: ChunkVoxelVolume): void => {
  ACTIVE_CHUNK_VOL.set(product, vol);
};

/** Returns the active chunk's voxel volume when its horizontal bounds match `(minX, minZ, spanM)`. */
export const getActiveChunkVolumeForBounds = (
  product: WorldProduct,
  minX: number,
  minZ: number,
  spanM: number,
): ChunkVoxelVolume | undefined => {
  const vol = ACTIVE_CHUNK_VOL.get(product);
  if (!vol) return undefined;
  return vol.originX === minX && vol.originZ === minZ && Math.abs(vol.n * vol.stepM - spanM) < 1e-6
    ? vol
    : undefined;
};

interface AoColumnSample {
  readonly height: number;
  readonly waterTop: number;
  readonly wet: boolean;
}

const DRY_OUT_OF_WORLD: AoColumnSample = {
  height: -Infinity,
  waterTop: -1e6,
  wet: false,
};

/** Samples a column in world space, returning `DRY_OUT_OF_WORLD` outside the world bounds. */
export const sampleAoColumn = (
  product: WorldProduct,
  wx: number,
  wz: number,
  stepM: number,
): AoColumnSample => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  if (wx < -half || wx >= half || wz < -half || wz >= half) return DRY_OUT_OF_WORLD;
  const cx = lodColumnCentre(hf, wx, stepM);
  const cz = lodColumnCentre(hf, wz, stepM);
  const col = sampleVoxelColumnWater(product, cx, cz);
  return {
    height: col.height,
    waterTop: col.waterLevel,
    wet: isWetColumn(col.height, col.waterLevel),
  };
};

// Multiplication by 257 expands an 8-bit layer to UNORM16. Its inverse
// modulo 65536 is -255, so larger draft indices also round-trip before
// the bundle assigns the final 0..254 layers.
export const decodeDraftSurface = (v: number) => (Math.round(v * 65535) * -255) & 65535;

/** Evaluates per-corner contact AO for a quad and returns its `TEXCOORD_1` plus diagonal flip flag. */
export const sampleContactQuadUv1 = (
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
  layer: number,
  sampleAo?: CornerAoSampler,
): { readonly uv1: ReturnType<typeof aoQuadUv1>; readonly flipDiag: boolean } => {
  if (!sampleAo) return { uv1: aoQuadUv1(1, 1, 1, 1, layer), flipDiag: false };
  const a0 = sampleAo(corners[0]!, corners[1]!, corners[2]!, normal);
  const a1 = sampleAo(corners[3]!, corners[4]!, corners[5]!, normal);
  const a2 = sampleAo(corners[6]!, corners[7]!, corners[8]!, normal);
  const a3 = sampleAo(corners[9]!, corners[10]!, corners[11]!, normal);
  return { uv1: aoQuadUv1(a0, a1, a2, a3, layer), flipDiag: a0 + a2 < a1 + a3 };
};
