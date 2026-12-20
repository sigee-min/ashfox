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
  readonly giBricks: readonly VoxelGiBrick[];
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
    giBricks: bakeChunkGiBricks(vol, product),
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

const populateSubVoxelGi = (
  brick: VoxelGiBrick,
  vol: ChunkVoxelVolume,
  lut: Float32Array,
  emMap: ReadonlyMap<number, readonly [number, number, number]>,
  brickMinY: number,
  cellScaleM: number,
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
    const worldY = vol.minY + (sv.y + 0.5) * vol.stepY;
    const py = VOXEL_GI_BRICK_HALO + Math.floor((worldY - brickMinY) / cellScaleM);
    if (py < 0 || py >= VOXEL_GI_BRICK_STRIDE) continue;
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

const brickAxisSpan = (
  p: number,
  coreSize: number,
  volStride: number,
): readonly [number, number] => {
  if (p === 0) return [0, 1];
  if (p === VOXEL_GI_BRICK_STRIDE - 1) return [volStride - 1, volStride];
  const lo = 1 + Math.floor(((p - VOXEL_GI_BRICK_HALO) / VOXEL_GI_BRICK_CORE) * coreSize);
  const hi = Math.max(
    lo + 1,
    1 + Math.floor(((p - VOXEL_GI_BRICK_HALO + 1) / VOXEL_GI_BRICK_CORE) * coreSize),
  );
  return [lo, Math.min(volStride, hi)];
};

interface BrickCellAccum {
  total: number;
  opSum: number;
  trSum: number;
  skySum: number;
  albR: number;
  albG: number;
  albB: number;
  albCount: number;
  emR: number;
  emG: number;
  emB: number;
}

const accumulateCellVoxel = (
  acc: BrickCellAccum,
  vol: ChunkVoxelVolume,
  table: ReturnType<typeof sourceTable>,
  lut: Float32Array,
  emMap: ReadonlyMap<number, readonly [number, number, number]>,
  leafVol: ChunkLeafVolume | null | undefined,
  vx: number,
  vy: number,
  vz: number,
): void => {
  const vIdx = (vz * vol.stride + vx) * vol.height + vy;
  acc.total += 1;
  acc.skySum += vol.skyLight[vIdx]! / 255;
  const code = vol.layers[vIdx]!;
  if (code <= 0) {
    const trans = leafTransmittanceAt(table, leafVol, vx, vy, vz);
    if (trans > 0) {
      acc.opSum += 0.65;
      acc.trSum += trans;
    }
    return;
  }
  const layer = code - 1;
  acc.opSum += 1;
  acc.albR += lut[layer * 3]!;
  acc.albG += lut[layer * 3 + 1]!;
  acc.albB += lut[layer * 3 + 2]!;
  acc.albCount += 1;
  const em = emMap.get(layer);
  if (em) {
    acc.emR = Math.max(acc.emR, em[0]);
    acc.emG = Math.max(acc.emG, em[1]);
    acc.emB = Math.max(acc.emB, em[2]);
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
  vxRange: readonly [number, number],
  vyRange: readonly [number, number],
  vzRange: readonly [number, number],
): void => {
  const bIdx = voxelGiCellIndex(px, py, pz);
  const [vx0, vx1] = vxRange;
  const [vz0, vz1] = vzRange;
  const [vy0, vy1] = vyRange;
  if (vy1 <= 0) {
    brick.opacity[bIdx] = 1;
    brick.skyVisibility[bIdx] = 0;
    return;
  }
  if (vy0 >= vol.height) {
    brick.opacity[bIdx] = 0;
    brick.skyVisibility[bIdx] = 1;
    return;
  }
  const totalCols = Math.max(1, (vx1 - vx0) * (vz1 - vz0));
  const belowCount = Math.max(0, -vy0) * totalCols;
  const aboveCount = Math.max(0, vy1 - vol.height) * totalCols;
  const acc: BrickCellAccum = {
    total: belowCount + aboveCount,
    opSum: belowCount,
    trSum: 0,
    skySum: aboveCount,
    albR: 0,
    albG: 0,
    albB: 0,
    albCount: 0,
    emR: 0,
    emG: 0,
    emB: 0,
  };
  const cVy0 = Math.max(0, vy0);
  const cVy1 = Math.min(vol.height, vy1);
  for (let vz = vz0; vz < vz1; vz += 1) {
    for (let vx = vx0; vx < vx1; vx += 1) {
      for (let vy = cVy0; vy < cVy1; vy += 1) {
        accumulateCellVoxel(acc, vol, table, lut, emMap, leafVol, vx, vy, vz);
      }
    }
  }
  const invTotal = 1 / Math.max(1, acc.total);
  brick.opacity[bIdx] = acc.opSum * invTotal;
  brick.transmittance[bIdx] = acc.trSum * invTotal;
  brick.skyVisibility[bIdx] = acc.skySum * invTotal;
  if (acc.albCount > 0) {
    const invAlb = 1 / acc.albCount;
    brick.albedo[bIdx * 3] = acc.albR * invAlb;
    brick.albedo[bIdx * 3 + 1] = acc.albG * invAlb;
    brick.albedo[bIdx * 3 + 2] = acc.albB * invAlb;
  }
  if (acc.emR > 0 || acc.emG > 0 || acc.emB > 0) {
    brick.emissive[bIdx * 3] = acc.emR;
    brick.emissive[bIdx * 3 + 1] = acc.emG;
    brick.emissive[bIdx * 3 + 2] = acc.emB;
  }
};

/**
 * Derives deterministic haloed `VoxelGiBrick` slices aligned to the canonical brick grid
 * (`brickSpan = VOXEL_GI_BRICK_CORE * cellScaleM`) from occupied voxels, subvoxel coverage,
 * foliage transmittance, linear albedo, and #3034 emission records.
 */
const bakeChunkGiBricks = (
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
): readonly VoxelGiBrick[] => {
  const meta = extractChunkGiMeta(vol);
  const spanM = vol.n * vol.stepM;
  const cellScaleM = spanM / VOXEL_GI_BRICK_CORE;
  const volTopY = vol.minY + vol.height * vol.stepY;
  const cyMin = Math.floor(vol.minY / Math.max(1e-6, spanM));
  const cyMax = Math.floor((volTopY - 1e-6) / Math.max(1e-6, spanM));
  const table = sourceTable(product);
  const lut = layerAlbedo(product);
  const emMap = sampleLayerEmission(table);
  const stride = VOXEL_GI_BRICK_STRIDE;
  const xRanges = Array.from({ length: stride }, (_, px) => brickAxisSpan(px, vol.n, vol.stride));
  const zRanges = Array.from({ length: stride }, (_, pz) => brickAxisSpan(pz, vol.n, vol.stride));
  const bricks: VoxelGiBrick[] = [];

  for (let cy = cyMin; cy <= cyMax; cy += 1) {
    const brickMinY = cy * spanM;
    const base = createVoxelGiBrick(
      meta.cx,
      cy,
      meta.cz,
      cellScaleM,
      options.staticBounceExcluded ?? true,
    );
    const brick: VoxelGiBrick = {
      ...base,
      boundsMin: [meta.boundsMin[0], brickMinY, meta.boundsMin[2]],
      boundsMax: [meta.boundsMax[0], brickMinY + spanM, meta.boundsMax[2]],
      valid: meta.valid,
    };
    const yRanges = Array.from({ length: stride }, (_, py) => {
      const yLo = brickMinY + (py - VOXEL_GI_BRICK_HALO) * cellScaleM;
      const yHi = yLo + cellScaleM;
      return [
        Math.floor((yLo - vol.minY) / Math.max(1e-6, vol.stepY)),
        Math.ceil((yHi - vol.minY) / Math.max(1e-6, vol.stepY)),
      ] as const;
    });
    for (let pz = 0; pz < stride; pz += 1) {
      const vzRange = zRanges[pz]!;
      for (let px = 0; px < stride; px += 1) {
        const vxRange = xRanges[px]!;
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
            vxRange,
            yRanges[py]!,
            vzRange,
          );
        }
      }
    }
    populateSubVoxelGi(brick, vol, lut, emMap, brickMinY, cellScaleM);
    solveVoxelGiBrick(
      brick,
      options.tier ?? 'high',
      options.sunDir ?? [0.45, 0.78, -0.42],
      options.sunRgb ?? [1, 0.96, 0.88],
      options.emissiveScale ?? 1,
    );
    bricks.push(brick);
  }
  return bricks;
};
