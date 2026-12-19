import type { WorldProduct } from '../../../../compiler/world/contract';

import {
  appendLightRgba,
  bakeVoxelBounce,
  createVoxelScratch,
  type VoxelColumn,
  type VoxelFrame,
  type VoxelSampler,
} from '../../../../lighting/voxelBounce';
import { SRGB_BYTE_TO_LINEAR } from '../../../../textures/colorSpace';
import { sourceTable } from './surfaceRegistry';
import type { ChunkVoxelVolume } from './worldChunkVolume';
import { bakeOwnerBlockLight, type BlockSources } from './worldBlockLight';
import { tileOf, tileSide, type OwnerNeighbourhood } from './worldRegionCache';

/** Linear mean albedo per atlas layer, from the atlas tile cache. */
const albedos = new WeakMap<WorldProduct, Float32Array>();
const layerAlbedo = (product: WorldProduct): Float32Array => {
  const cached = albedos.get(product);
  if (cached) return cached;
  const colors = sourceTable(product).albedo;
  const lut = new Float32Array(colors.length * 3);
  for (let layer = 0; layer < colors.length; layer += 1) {
    const rgb = colors[layer]!;
    for (let c = 0; c < 3; c += 1) lut[layer * 3 + c] = SRGB_BYTE_TO_LINEAR[rgb[c]!]!;
  }
  albedos.set(product, lut);
  return lut;
};

const scratch = createVoxelScratch();
const ACTIVE_CHUNK_BAKE = new WeakMap<
  WorldProduct,
  { readonly key: string; readonly field: LightBakeField; readonly gen: number }
>();

const chunkBakeKey = (originX: number, originZ: number, n: number, stepM: number): string =>
  `${originX},${originZ},${n},${stepM}`;

export interface LightBakeField {
  readonly vol: ChunkVoxelVolume;
  readonly block: Uint8Array | null;
  readonly sampler: VoxelSampler;
  readonly frame: VoxelFrame;
}

/** Projects an owner column, preserving the owner's stamped halo and vertical alignment. */
const ownerColumn = (f: BlockSources, px: number, pz: number): VoxelColumn | undefined => {
  const n = f.vol.n;
  const [tx, tz] = [tileOf(px - 1, n, f.radius), tileOf(pz - 1, n, f.radius)];
  if (tx < 0 || tz < 0) return undefined;
  const t = tz * tileSide(f.radius) + tx;
  const owner = f.tiles[t];
  if (!owner) return undefined;
  const x = px - (tx - f.radius) * n;
  const z = pz - (tz - f.radius) * n;
  return {
    materials: owner.layers,
    sky: owner.skyLight,
    width: owner.stride,
    depth: owner.stride,
    height: owner.height,
    x,
    z,
    y0: -f.tileDy[t]!,
    base: (z * owner.stride + x) * owner.height,
  };
};

const cacheOwnerColumns = (sources: BlockSources) => {
  const span = sources.vol.stride + 2;
  const cols = new Array<VoxelColumn | null | undefined>(span * span);
  return (x: number, z: number): VoxelColumn | undefined => {
    if (x < -1 || x >= span - 1 || z < -1 || z >= span - 1) return ownerColumn(sources, x, z);
    const i = (z + 1) * span + x + 1;
    if (cols[i] === undefined) cols[i] = ownerColumn(sources, x, z) ?? null;
    return cols[i] ?? undefined;
  };
};

const alignOwners = (owners: OwnerNeighbourhood): BlockSources => {
  const { vol, tiles } = owners;
  const tileDy = new Int32Array(tiles.length);
  tiles.forEach((o, t) => {
    if (!o) return;
    if (o.n !== vol.n || o.stepM !== vol.stepM || o.stepY !== vol.stepY) {
      throw new Error('Light bake: neighbour regions must share the chunk lattice');
    }
    tileDy[t] = Math.round((vol.minY - o.minY) / vol.stepY);
  });
  return { ...owners, tileDy };
};

const readBlock = (
  vol: ChunkVoxelVolume,
  block: Uint8Array | null,
  x: number,
  y: number,
  z: number,
): number =>
  block && x >= 0 && x < vol.stride && z >= 0 && z < vol.stride && y >= 0 && y < vol.height
    ? block[(z * vol.stride + x) * vol.height + y]!
    : 0;

/** Adapts owner volumes and world emitters to the shared voxel baker. */
export const bakeLightField = (
  owners: OwnerNeighbourhood,
  product: WorldProduct,
  seeded: boolean,
): LightBakeField => {
  const sources = alignOwners(owners);
  const { vol } = sources;
  const block = seeded ? bakeOwnerBlockLight(sources, product) : null;
  const sampler = bakeVoxelBounce(
    {
      size: [vol.stride, vol.height, vol.stride],
      columnAt: cacheOwnerColumns(sources),
      skyAt: (column, idx) => column.sky[idx]!,
      blockAt: block ? (x, y, z) => readBlock(vol, block, x, y, z) : () => 0,
      albedo: layerAlbedo(product),
      groundAlbedo: [0, 0, 0],
    },
    scratch,
  );
  const field: LightBakeField = {
    vol,
    block,
    sampler,
    frame: {
      origin: [vol.originX, vol.minY, vol.originZ],
      step: [vol.stepM, vol.stepY, vol.stepM],
      padding: [1, 0, 1],
    },
  };
  ACTIVE_CHUNK_BAKE.set(product, {
    key: chunkBakeKey(vol.originX, vol.originZ, vol.n, vol.stepM),
    field,
    gen: scratch.gen,
  });
  return field;
};

/** Returns the active chunk's baked light field when it still owns the module scratch buffer. */
export const activeChunkLightBake = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  n: number,
  stepM: number,
): LightBakeField | undefined => {
  const entry = ACTIVE_CHUNK_BAKE.get(product);
  if (!entry || entry.gen !== scratch.gen) return undefined;
  return entry.key === chunkBakeKey(originX, originZ, n, stepM) ? entry.field : undefined;
};

export const sampleVertexLightBake = (
  f: LightBakeField,
  positions: ArrayLike<number>,
  at: number,
  normal: readonly [number, number, number],
  out: number[],
): void => {
  appendLightRgba(f.sampler.vertexRgba(positions, at, normal, f.frame), out);
};

export const sampleQuadLightBake = (
  f: LightBakeField,
  corners: ArrayLike<number>,
  normal: readonly [number, number, number],
  out: number[],
  at = 0,
): void => {
  for (let k = 0; k < 4; k += 1) {
    appendLightRgba(f.sampler.vertexRgba(corners, at + k * 3, normal, f.frame), out);
  }
};
