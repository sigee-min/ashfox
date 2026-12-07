import type {
  WorldBiomeId,
  WorldLandUse,
  WorldLandUseMask,
  WorldProduct,
} from '../../../../compiler/world/contract';
import { WORLD_BIOME_IDS } from '../../../../compiler/world/contract';
import { resolveWorldLandUse } from '../../../../compiler/world/landUse';
import { srgb, toLinear } from '../../../../textures/colorSpace';
import { createVertexColorWriter } from '../../../../textures/vertexColor';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive } from '../mesh/primitive';
import { atlasSlotAlbedoSrgb, atlasTileIndex } from './worldAtlas';
import { columnGridIndex, isWetColumn, type ChunkColumnScratch } from './worldColumns';
import { emitFloraTufts, type FloraEmitTarget, type FloraMeshBuffer } from './worldFloraCard';
import {
  SHORELINE_PROFILE,
  VILLAGE_YARD_PROFILE,
  allowedFloraLandUse,
  collectChunkExclusions,
  collectChunkTreeCenters,
  insideAnyBox,
  isUnderCanopyShade,
  patchFbm2d,
  selectEcologicalDrift,
  type ExclusionBox,
} from './worldFloraData';
import { sampleAoColumn } from './worldTerrainAo';

export type { FloraMeshBuffer } from './worldFloraCard';

const DIRT_IDX = atlasTileIndex('dirt');
const GRASS_HOST_TILES: ReadonlySet<number> = new Set([
  atlasTileIndex('grass_top'),
  atlasTileIndex('moss'),
  atlasTileIndex('tundra_lichen'),
]);
const ARID_HOST_TILES: ReadonlySet<number> = new Set([
  atlasTileIndex('beach_sand'),
  DIRT_IDX,
  atlasTileIndex('terracotta'),
]);
const isAllowedHostTile = (biome: WorldBiomeId, tileIdx: number): boolean => {
  if (biome === 'beach_sand' || biome === 'desert_sand') return ARID_HOST_TILES.has(tileIdx);
  if (biome === 'savanna') return GRASS_HOST_TILES.has(tileIdx) || tileIdx === DIRT_IDX;
  return GRASS_HOST_TILES.has(tileIdx);
};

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
): { readonly steep: boolean; readonly nearWater: boolean; readonly edgeClamp: boolean } => {
  let steep = false;
  let nearWater = false;
  let edgeClamp = false;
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
  return { steep, nearWater, edgeClamp };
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
  biome: WorldBiomeId,
  wx: number,
  wz: number,
  seed: number,
  lu: WorldLandUse,
  nearWater: boolean,
  treeCenters: readonly (readonly [number, number])[],
) => {
  const patchMeadow = patchFbm2d(wx, wz, 11, seed + 1901);
  const patchClump = patchFbm2d(wx - 23, wz + 41, 4.5, seed + 5507);
  const patchFlower = patchFbm2d(wx + 37, wz - 19, 10, seed + 3313);
  const isYard = lu === 'village_yard';
  const profile = isYard
    ? VILLAGE_YARD_PROFILE
    : nearWater
      ? SHORELINE_PROFILE
      : selectEcologicalDrift(
          biome,
          patchMeadow,
          patchFlower,
          isUnderCanopyShade(wx, wz, treeCenters),
        );
  return { profile, patchMeadow, patchClump, isYard };
};

interface ChunkFloraCtx {
  readonly dst: FloraEmitTarget;
  readonly product: WorldProduct;
  readonly scratch: ChunkColumnScratch;
  readonly n: number;
  readonly originX: number;
  readonly originZ: number;
  readonly stepM: number;
  readonly floraDensity: number;
  readonly exclusions: readonly ExclusionBox[];
  readonly landUse: WorldLandUseMask;
  readonly treeCenters: readonly (readonly [number, number])[];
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
  const biome = WORLD_BIOME_IDS[scratch.biomes[cellIdx]!]!;
  if (
    isWetColumn(h, scratch.waterTops[cellIdx]!) ||
    h <= hf.seaLevel ||
    (scratch.flags[cellIdx]! & 1) !== 0 ||
    !isAllowedHostTile(biome, scratch.tiles[cellIdx]!)
  ) {
    return false;
  }
  const gIdx = columnGridIndex(hf, wx, wz);
  const inOpening = ctx.product.caves.some((c) =>
    c.openings.some(
      (op) => Math.hypot(wx - op.position[0], wz - op.position[2]) <= op.radius + 1.5,
    ),
  );
  return !(
    hf.roadMask[gIdx]! >= 0.12 ||
    hf.waterLevel[gIdx]! > h + 0.02 ||
    (hf.cavePortalMask[gIdx]! & 3) !== 0 ||
    inOpening ||
    hf.normals[gIdx * 3 + 1]! < 0.35 ||
    insideAnyBox(wx, wz, ctx.exclusions)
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
  const { steep, nearWater, edgeClamp } = hasSteepOrWetNeighbor(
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
  const biome = WORLD_BIOME_IDS[scratch.biomes[cellIdx]!]!;
  const { profile, patchMeadow, patchClump, isYard } = resolveColumnProfile(
    biome,
    wx,
    wz,
    scratch.seed,
    lu,
    nearWater,
    ctx.treeCenters,
  );
  if (!profile) return;
  const [sr, sg, sb] = atlasSlotAlbedoSrgb(scratch.slots[cellIdx]!);
  const hf = ctx.product.heightfield;
  const gIdx = columnGridIndex(hf, wx, wz) * 3;
  emitFloraTufts(ctx.dst, {
    wx,
    h,
    wz,
    stepM,
    seed: scratch.seed,
    profile,
    floraDensity: ctx.floraDensity,
    terrainLin: toLinear(srgb(sr / 255, sg / 255, sb / 255)),
    groundNorm: [hf.normals[gIdx]!, hf.normals[gIdx + 1]!, hf.normals[gIdx + 2]!],
    patchLush: patchMeadow,
    patchClump,
    isYard,
    edgeClamp: edgeClamp || nearAnyExclusion(wx, wz, stepM, ctx.exclusions),
  });
};

/**
 * Generates full-silhouette 4v alpha-cutout ground flora for one LOD0 chunk (`null` when empty or `floraDensity <= 0`).
 * Strictly excludes buildings, door approaches, roads, plazas, bridges, sheer cliffs (`>=4m`), and water;
 * emits multi-strata clumped drifts with asymmetric crossed cards, ground-normal lighting, and root AO grounding.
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
  const dst: FloraEmitTarget = {
    positions: [],
    normals: [],
    uvs: [],
    uv1: [],
    indices: [],
    colors: createVertexColorWriter(4),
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
    exclusions: collectChunkExclusions(product, originX, originZ, n * stepM),
    landUse: resolveWorldLandUse(product),
    treeCenters: collectChunkTreeCenters(product, originX, originZ, n * stepM),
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
    colors: dst.colors.finish(),
    indices: dst.indices,
  };
};

/** Dedicated alpha-cutout flora material (`world_flora_mask`) with wind-sway metadata. */
export const buildFloraMaterial = (floraBaseTexIdx: number): GltfMaterial => ({
  name: 'world_flora_mask',
  pbrMetallicRoughness: {
    baseColorTexture: { index: floraBaseTexIdx },
    metallicFactor: 0,
    roughnessFactor: 0.88,
  },
  alphaMode: 'MASK',
  alphaCutoff: 0.5,
  doubleSided: true,
  extras: { ashfoxFlora: { windSway: true, swayAmplitude: 0.14, swayFrequency: 1.6 } },
});

/** Compiles one LOD0 ground flora mesh primitive with linear vertex colors and tip-sway `TEXCOORD_1`. */
export const compileFloraPrimitive = (
  writer: GltfBinaryWriter,
  buf: FloraMeshBuffer,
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
    undefined,
    buf.uv1,
  );
