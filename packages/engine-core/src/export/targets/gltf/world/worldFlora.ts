import { FOLIAGE_CUTOFF } from '../../../../../../library/sdk/spec/foliage';
import { fullLandUse, type LandUseView } from '../../../../compiler/world/landUseView';
import type { WorldBiomeId, WorldLandUse, WorldProduct } from '../../../../compiler/world/contract';

import { srgb, toLinear } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type VertexColorWriter } from '../../../../textures/vertexColor';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive, lightBakeStream } from '../mesh/primitive';
import { sourceTable } from './surfaceRegistry';

import { columnGridIndex, isWetColumn, type ChunkColumnScratch } from './worldColumns';
import { isCorridorFloraCleared } from '../../../../compiler/world/corridorClearance';
import { foliageMotion } from '../material/material';
import { emitFloraPlant, type FloraMeshBuffer } from './worldFloraCard';
import {
  allowedFloraLandUse,
  isUnderCanopyShade,
  patchFbm2d,
  sampleCanopyGroundOcclusion,
} from './worldFloraData';
import { getChunkTreeCentersIndexed } from './worldTreeIndex';
import { chunkFloraFeatures, insideAnyBox, type ExclusionBox } from './worldFloraIndex';
import { activeChunkLightBake, type LightBakeField } from './worldLightBake';
import { sampleAoColumn } from './worldTerrainAo';

export type { FloraMeshBuffer } from './worldFloraCard';

const NEIGHBOR_8: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

const sampleNeighborState = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  nx: number,
  nz: number,
): { readonly nh: number; readonly wt: number; readonly wet: boolean } => {
  if (nx >= 0 && nz >= 0 && nx < n && nz < n) {
    const nIdx = nz * n + nx;
    const nh = scratch.heights[nIdx]!;
    const wt = scratch.waterTops[nIdx]!;
    return { nh, wt, wet: isWetColumn(nh, wt) };
  }
  const sample = sampleAoColumn(
    product,
    originX + (nx + 0.5) * stepM,
    originZ + (nz + 0.5) * stepM,
    stepM,
  );
  return { nh: sample.height, wt: sample.waterTop, wet: sample.wet };
};

const hasSteepOrWetNeighbor = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  lx: number,
  lz: number,
  h: number,
): {
  readonly steep: boolean;
  readonly nearWater: boolean;
  readonly edgeClamp: boolean;
  readonly cavityAo: number;
} => {
  let steep = false;
  let nearWater = false;
  let edgeClamp = false;
  let tallerNeighbors = 0;
  for (const [dx, dz] of NEIGHBOR_8) {
    const [nx, nz] = [lx + dx, lz + dz];
    const orth = dx === 0 || dz === 0;
    const { nh, wt, wet } = sampleNeighborState(
      product,
      scratch,
      n,
      originX,
      originZ,
      stepM,
      nx,
      nz,
    );
    if (nh > h + 0.25) tallerNeighbors += orth ? 1 : 0.5;
    if (orth && nh > -1e5 && Math.abs(nh - h) >= 4) steep = true;
    if (wet) {
      edgeClamp = true;
      if (orth && wt >= h - 1.25) nearWater = true;
    } else {
      const gIdx = columnGridIndex(
        product.heightfield,
        originX + (nx + 0.5) * stepM,
        originZ + (nz + 0.5) * stepM,
      );
      if (product.heightfield.roadMask[gIdx]! >= 0.12) edgeClamp = true;
    }
  }
  const cavityAo = Math.max(0.65, 1 - tallerNeighbors * 0.065);
  return { steep, nearWater, edgeClamp, cavityAo };
};

const nearAnyExclusion = (
  wx: number,
  wz: number,
  stepM: number,
  exclusions: readonly ExclusionBox[],
): boolean =>
  insideAnyBox(wx - 0.8 * stepM, wz, exclusions) ||
  insideAnyBox(wx + 0.8 * stepM, wz, exclusions) ||
  insideAnyBox(wx, wz - 0.8 * stepM, exclusions) ||
  insideAnyBox(wx, wz + 0.8 * stepM, exclusions);

const resolveColumnProfile = (
  habitats: WorldProduct['flora']['habitats'],
  biome: WorldBiomeId,
  wx: number,
  wz: number,
  seed: number,
  lu: WorldLandUse,
  nearWater: boolean,
  nearStreet: boolean,
  treeCenters: readonly (readonly [number, number])[],
) => {
  const patchMeadow = patchFbm2d(wx, wz, 14, seed + 1901);
  const patchClump = patchFbm2d(wx - 23, wz + 41, 6, seed + 5507);
  const patchFlower = patchFbm2d(wx + 37, wz - 19, 13, seed + 3313);
  const isYard = lu === 'village_yard';
  const habitat = isYard ? (nearStreet ? 'verge' : 'yard') : nearWater ? 'shore' : biome;
  const profile = habitats[habitat]?.find(
    (r) =>
      patchMeadow > (r.meadow_gt ?? -1) &&
      patchMeadow < (r.meadow_lt ?? 2) &&
      patchFlower > (r.flower_gt ?? -1) &&
      patchFlower < (r.flower_lt ?? 2) &&
      (!r.shade || isUnderCanopyShade(wx, wz, treeCenters)),
  );
  return { profile, patchMeadow, patchClump, isYard };
};

interface ChunkFloraCtx {
  readonly dst: FloraMeshBuffer<VertexColorWriter>;
  readonly product: WorldProduct;
  readonly scratch: ChunkColumnScratch;
  readonly n: number;
  readonly originX: number;
  readonly originZ: number;
  readonly stepM: number;
  readonly floraDensity: number;
  readonly features: ReturnType<typeof chunkFloraFeatures>;
  readonly landUse: LandUseView;
  readonly treeCenters: readonly (readonly [number, number])[];
  readonly light?: LightBakeField;
}

const canEmitFloraColumn = (
  ctx: ChunkFloraCtx,
  cellIdx: number,
  wx: number,
  wz: number,
  h: number,
): boolean => {
  const { scratch } = ctx;
  const hf = ctx.product.heightfield;
  const biome = ctx.product.heightfield.biomeProfiles[scratch.biomes[cellIdx]!]!;
  if (
    isWetColumn(h, scratch.waterTops[cellIdx]!) ||
    h <= hf.seaLevel ||
    (scratch.flags[cellIdx]! & 9) !== 0 ||
    (!biome.plants &&
      !sourceTable(ctx.product).traits[scratch.tiles[cellIdx]!]!.hosts.some(
        (host) => host === biome.id,
      ))
  ) {
    return false;
  }
  const gIdx = columnGridIndex(hf, wx, wz);
  return !(
    hf.roadMask[gIdx]! >= 0.12 ||
    isCorridorFloraCleared(hf.roadMask, gIdx) ||
    hf.waterLevel[gIdx]! > h + 0.02 ||
    (hf.cavePortalMask[gIdx]! & 3) !== 0 ||
    ctx.features.isNearOpening(wx, wz) ||
    hf.normals[gIdx * 3 + 1]! < 0.35 ||
    insideAnyBox(wx, wz, ctx.features.exclusions)
  );
};

const emitColumnFlora = (ctx: ChunkFloraCtx, lx: number, lz: number): void => {
  const { scratch, n, stepM } = ctx;
  const cellIdx = lz * n + lx;
  const h = scratch.heights[cellIdx]!;
  const [wx, wz] = [ctx.originX + (lx + 0.5) * stepM, ctx.originZ + (lz + 0.5) * stepM];
  if (!canEmitFloraColumn(ctx, cellIdx, wx, wz, h)) return;
  const lu = allowedFloraLandUse(ctx.landUse, wx, wz, stepM);
  if (lu === null) return;
  const { steep, nearWater, edgeClamp, cavityAo } = hasSteepOrWetNeighbor(
    ctx.product,
    scratch,
    n,
    ctx.originX,
    ctx.originZ,
    stepM,
    lx,
    lz,
    h,
  );
  if (steep) return;
  const biome = ctx.product.heightfield.biomeProfiles[scratch.biomes[cellIdx]!]!;
  const { profile, patchMeadow, patchClump, isYard } = resolveColumnProfile(
    ctx.product.flora.habitats,
    biome.id,
    wx,
    wz,
    scratch.seed,
    lu,
    nearWater,
    edgeClamp,
    ctx.treeCenters,
  );
  if (!profile?.density) return;
  const [sr, sg, sb] = sourceTable(ctx.product).albedo[scratch.slots[cellIdx]!]!;
  const groundOcc = cavityAo * sampleCanopyGroundOcclusion(wx, wz, ctx.treeCenters);
  emitFloraPlant(ctx.dst, {
    wx,
    h,
    wz,
    stepM,
    seed: scratch.seed,
    profile,
    floraDensity: ctx.floraDensity,
    terrainLin: toLinear(srgb(sr / 255, sg / 255, sb / 255)),
    groundOcc,
    patchLush: patchMeadow,
    patchClump,
    isYard,
    edgeClamp: edgeClamp || nearAnyExclusion(wx, wz, stepM, ctx.features.exclusions),
    minX: ctx.originX,
    maxX: ctx.originX + n * stepM,
    minZ: ctx.originZ,
    maxZ: ctx.originZ + n * stepM,
    light: ctx.light,
  });
};

/**
 * Generates rooted, curved, splayed 128x128 PBR ground flora for one LOD0 chunk (`null` when empty or `floraDensity <= 0`).
 * Emits at most one plant cluster per voxel column with dome normals, ~0.55 root AO, wind `TEXCOORD_1`, and baked `_LIGHT_ST`.
 */
export const buildChunkFloraMesh = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  originX: number,
  originZ: number,
  stepM: number,
  n: number,
  floraDensity: number,
): FloraMeshBuffer | null => {
  if (floraDensity <= 0) return null;
  const light = activeChunkLightBake(product, originX, originZ, n, stepM);
  const dst: FloraMeshBuffer<VertexColorWriter> = {
    positions: [],
    normals: [],
    uvs: [],
    uv1: [],
    tangents: [],
    indices: [],
    colors: createVertexColorWriter(4),
    ...(light ? { lightBake: [] } : {}),
  };
  const ctx: ChunkFloraCtx = {
    dst,
    product,
    scratch,
    n,
    originX,
    originZ,
    stepM,
    floraDensity,
    features: chunkFloraFeatures(product, originX, originZ, n * stepM),
    landUse: fullLandUse(product.landUse),
    treeCenters: getChunkTreeCentersIndexed(product, originX, originZ),
    light,
  };
  for (let lz = 0; lz < n; lz += 1) {
    for (let lx = 0; lx < n; lx += 1) emitColumnFlora(ctx, lx, lz);
  }
  if (dst.indices.length === 0) return null;
  return {
    positions: dst.positions,
    normals: dst.normals,
    uvs: dst.uvs,
    uv1: dst.uv1,
    ...(dst.tangents?.length ? { tangents: dst.tangents } : {}),
    colors: dst.colors.finish(),
    indices: dst.indices,
    ...(dst.lightBake?.length ? { lightBake: dst.lightBake } : {}),
  };
};

/** Dedicated alpha-cutout flora material (`world_flora_mask`) with aligned PBR maps derived from `floraBaseTexIdx`. */
export const buildFloraMaterial = (floraBaseTexIdx: number): GltfMaterial => ({
  name: 'world_flora_mask',
  pbrMetallicRoughness: {
    baseColorTexture: { index: floraBaseTexIdx, texCoord: 0 },
    metallicRoughnessTexture: { index: floraBaseTexIdx + 2, texCoord: 0 },
    metallicFactor: 0,
    roughnessFactor: 1,
  },
  normalTexture: { index: floraBaseTexIdx + 1, texCoord: 0, scale: 0.75 },
  occlusionTexture: { index: floraBaseTexIdx + 2, texCoord: 0, strength: 1 },
  alphaMode: 'MASK',
  alphaCutoff: FOLIAGE_CUTOFF,
  doubleSided: true,
  extras: {
    ashfoxFlora: foliageMotion(0.09, 1.45),
  },
});

/** Compiles one LOD0 ground flora mesh primitive with linear vertex colors, wind `TEXCOORD_1`, and baked `_LIGHT_ST`. */
export const compileFloraPrimitive = (
  writer: GltfBinaryWriter,
  buf: Omit<FloraMeshBuffer, 'positions'> & {
    readonly positions: ArrayLike<number>;
  },
  material: number,
): GltfPrimitive =>
  compileGltfPrimitive(
    writer,
    buf.positions,
    buf.normals,
    buf.uvs,
    undefined,
    material,
    buf.indices,
    buf.colors,
    buf.tangents,
    buf.uv1,
    undefined,
    undefined,
    undefined,
    undefined,
    lightBakeStream(buf.lightBake, buf.positions.length / 3),
  );
