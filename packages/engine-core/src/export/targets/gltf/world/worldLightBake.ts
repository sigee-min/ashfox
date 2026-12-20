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
import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_BRICK_STRIDE,
  createVoxelGiBrick,
  solveVoxelGiBrick,
  voxelGiCellIndex,
  type VoxelGiBrick,
  type VoxelGiTier,
} from '../../../../../../library/sdk/spec/voxelGi';
import { sourceTable } from './surfaceRegistry';
import {
  chunkSubVoxelCoverage,
  extractChunkGiMeta,
  type ChunkVoxelVolume,
} from './worldChunkVolume';
import type { ChunkLeafVolume } from './worldLeafVolume';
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
  readonly giBrick: VoxelGiBrick;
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
    giBrick: bakeChunkGiBrick(vol, product),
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

const sampleLayerEmission = (
  table: ReturnType<typeof sourceTable>,
): Map<number, readonly [number, number, number]> => {
  const map = new Map<number, readonly [number, number, number]>();
  for (const em of table.emissiveLayers) {
    map.set(em.layer, [
      em.rgb[0] * em.intensity,
      em.rgb[1] * em.intensity,
      em.rgb[2] * em.intensity,
    ]);
  }
  return map;
};

const leafTransmittanceAt = (
  table: ReturnType<typeof sourceTable>,
  lv: ChunkLeafVolume | null | undefined,
  vx: number,
  vy: number,
  vz: number,
): number => {
  if (!lv || lv.count === 0) return 0;
  if (vx < 0 || vx >= lv.stride || vz < 0 || vz >= lv.stride || vy < 0 || vy >= lv.height) return 0;
  const code = lv.cells[(vz * lv.stride + vx) * lv.height + vy]!;
  if (code <= 0) return 0;
  const slot = table.leaves.slots[code - 1];
  const recipe = slot !== undefined ? table.records[slot]?.recipe : undefined;
  return recipe && 'translucency' in recipe.value ? recipe.value.translucency : 0.34;
};

const mapBrickCoord = (p: number, size: number): number =>
  Math.max(
    0,
    Math.min(
      size - 1,
      Math.floor(((p - VOXEL_GI_BRICK_HALO) / Math.max(1, VOXEL_GI_BRICK_CORE)) * size),
    ),
  );

const populateSubVoxelGi = (
  brick: VoxelGiBrick,
  vol: ChunkVoxelVolume,
  lut: Float32Array,
  emMap: ReadonlyMap<number, readonly [number, number, number]>,
): void => {
  for (let i = 0; i < vol.subVoxels.length; i += 1) {
    const sv = vol.subVoxels[i]!;
    const px =
      VOXEL_GI_BRICK_HALO +
      Math.max(
        0,
        Math.min(
          VOXEL_GI_BRICK_CORE - 1,
          Math.floor((sv.x / Math.max(1, vol.n)) * VOXEL_GI_BRICK_CORE),
        ),
      );
    const py =
      VOXEL_GI_BRICK_HALO +
      Math.max(
        0,
        Math.min(
          VOXEL_GI_BRICK_CORE - 1,
          Math.floor((sv.y / Math.max(1, vol.height)) * VOXEL_GI_BRICK_CORE),
        ),
      );
    const pz =
      VOXEL_GI_BRICK_HALO +
      Math.max(
        0,
        Math.min(
          VOXEL_GI_BRICK_CORE - 1,
          Math.floor((sv.z / Math.max(1, vol.n)) * VOXEL_GI_BRICK_CORE),
        ),
      );
    const idx = voxelGiCellIndex(px, py, pz);
    const cov = chunkSubVoxelCoverage(sv);
    if (cov > brick.opacity[idx]!) {
      brick.opacity[idx] = cov;
      const o = sv.layer * 3;
      if (o + 2 < lut.length) {
        brick.albedo[idx * 3] = lut[o]!;
        brick.albedo[idx * 3 + 1] = lut[o + 1]!;
        brick.albedo[idx * 3 + 2] = lut[o + 2]!;
      }
    }
    const em = emMap.get(sv.layer);
    if (em) {
      brick.emissive[idx * 3] = Math.max(brick.emissive[idx * 3]!, em[0]);
      brick.emissive[idx * 3 + 1] = Math.max(brick.emissive[idx * 3 + 1]!, em[1]);
      brick.emissive[idx * 3 + 2] = Math.max(brick.emissive[idx * 3 + 2]!, em[2]);
    }
  }
};

const fillBrickCell = (
  brick: VoxelGiBrick,
  vol: ChunkVoxelVolume,
  table: ReturnType<typeof sourceTable>,
  lut: Float32Array,
  emMap: ReadonlyMap<number, readonly [number, number, number]>,
  leafVol: ChunkLeafVolume | null | undefined,
  px: number,
  py: number,
  pz: number,
  vx: number,
  vy: number,
  vz: number,
): void => {
  const vIdx = (vz * vol.stride + vx) * vol.height + vy;
  const bIdx = voxelGiCellIndex(px, py, pz);
  brick.skyVisibility[bIdx] = vol.skyLight[vIdx]! / 255;
  const code = vol.layers[vIdx]!;
  if (code > 0) {
    const layer = code - 1;
    brick.opacity[bIdx] = 1;
    brick.albedo[bIdx * 3] = lut[layer * 3]!;
    brick.albedo[bIdx * 3 + 1] = lut[layer * 3 + 1]!;
    brick.albedo[bIdx * 3 + 2] = lut[layer * 3 + 2]!;
    const em = emMap.get(layer);
    if (em) {
      brick.emissive[bIdx * 3] = em[0];
      brick.emissive[bIdx * 3 + 1] = em[1];
      brick.emissive[bIdx * 3 + 2] = em[2];
    }
    return;
  }
  const trans = leafTransmittanceAt(table, leafVol, vx, vy, vz);
  if (trans > 0) {
    brick.opacity[bIdx] = 0.65;
    brick.transmittance[bIdx] = trans;
  }
};

/**
 * Derives a deterministic haloed `VoxelGiBrick` from occupied voxels, actual subvoxel coverage,
 * foliage transmittance, linear albedo, and #3034 emission records.
 */
const bakeChunkGiBrick = (
  vol: ChunkVoxelVolume,
  product: WorldProduct,
  options: {
    readonly leafVol?: ChunkLeafVolume | null;
    readonly tier?: VoxelGiTier;
    readonly sunDir?: readonly [number, number, number];
    readonly sunRgb?: readonly [number, number, number];
    readonly emissiveScale?: number;
    readonly staticBounceExcluded?: boolean;
  } = {},
): VoxelGiBrick => {
  const meta = extractChunkGiMeta(vol);
  const base = createVoxelGiBrick(
    meta.cx,
    Math.floor(vol.minY / Math.max(1e-6, VOXEL_GI_BRICK_CORE * vol.stepY)),
    meta.cz,
    meta.cellScaleM,
    options.staticBounceExcluded ?? true,
  );
  const brick: VoxelGiBrick = {
    ...base,
    boundsMin: meta.boundsMin,
    boundsMax: meta.boundsMax,
    valid: meta.valid,
  };
  const table = sourceTable(product);
  const lut = layerAlbedo(product);
  const emMap = sampleLayerEmission(table);
  const stride = VOXEL_GI_BRICK_STRIDE;
  const volCoord = (p: number): number =>
    p === 0 ? 0 : p === stride - 1 ? vol.stride - 1 : 1 + mapBrickCoord(p, vol.n);

  for (let pz = 0; pz < stride; pz += 1) {
    const vz = volCoord(pz);
    for (let px = 0; px < stride; px += 1) {
      const vx = volCoord(px);
      for (let py = 0; py < stride; py += 1) {
        fillBrickCell(
          brick,
          vol,
          table,
          lut,
          emMap,
          options.leafVol,
          px,
          py,
          pz,
          vx,
          mapBrickCoord(py, vol.height),
          vz,
        );
      }
    }
  }
  populateSubVoxelGi(brick, vol, lut, emMap);
  solveVoxelGiBrick(
    brick,
    options.tier ?? 'high',
    options.sunDir ?? [0.45, 0.78, -0.42],
    options.sunRgb ?? [1, 0.96, 0.88],
    options.emissiveScale ?? 1,
  );
  return brick;
};
