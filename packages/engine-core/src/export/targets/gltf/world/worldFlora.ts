import type {
  WorldBiomeId,
  WorldLandUse,
  WorldLandUseMask,
  WorldProduct,
} from '../../../../compiler/world/contract';
import { WORLD_BIOME_IDS } from '../../../../compiler/world/contract';
import { resolveWorldLandUse } from '../../../../compiler/world/landUse';
import { linearFactor, srgb, toLinear, type LinearRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive } from '../mesh/primitive';
import { atlasSlotAlbedoSrgb, atlasTileIndex } from './worldAtlas';
import { worldBlockHash } from './worldBlockHash';
import { columnGridIndex, isWetColumn, type ChunkColumnScratch } from './worldColumns';
import {
  SHORELINE_PROFILE,
  VILLAGE_YARD_PROFILE,
  allowedFloraLandUse,
  collectChunkExclusions,
  collectChunkTreeCenters,
  insideAnyBox,
  isUnderCanopyShade,
  patchFbm2d,
  pickSpecies,
  selectEcologicalDrift,
  type BiomeFloraProfile,
  type ExclusionBox,
  type FloraSpecies,
} from './worldFloraData';
import { floraCellHull, floraCellUvRect } from './worldFloraTex';
import { sampleAoColumn } from './worldTerrainAo';

export interface FloraMeshBuffer {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: LinearVertexColors;
  readonly indices: number[];
}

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
const ROOT_GROUND_AO = 0.88;
const MAX_CHUNK_FLORA_VERTS = 60000;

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

interface FloraEmitTarget {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly indices: number[];
  readonly colors: ReturnType<typeof createVertexColorWriter>;
}

const pushFloraHull = (
  dst: FloraEmitTarget,
  cx: number,
  cy: number,
  cz: number,
  width: number,
  height: number,
  angle: number,
  phase01: number,
  spec: FloraSpecies,
  tintLin: LinearRgb,
  terrainLin: LinearRgb,
): void => {
  const [u0, v0, u1, v1] = floraCellUvRect(spec.cell);
  const hull = floraCellHull(spec.cell);
  const [ca, sa] = [Math.cos(angle), Math.sin(angle)];
  const [dx, dz] = [ca * width * 0.5, sa * width * 0.5];
  const ny = 0.987;
  const nxy = Math.sqrt(1 - ny * ny);
  const [nx, nz] = [-sa * nxy, ca * nxy];
  const base = dst.positions.length / 3;
  const hQ = Math.max(1, Math.round(height * 64));
  const phaseStep = Math.round(phase01 * 64) / 64;
  const packedUv1X = spec.sway ? hQ + Math.min(63 / 64, Math.max(1 / 64, phaseStep)) : 0;
  const rootColor = linearFactor(
    terrainLin[0] * ROOT_GROUND_AO,
    terrainLin[1] * ROOT_GROUND_AO,
    terrainLin[2] * ROOT_GROUND_AO,
  );
  const tipColor = spec.tintByGround
    ? linearFactor(
        Math.min(1, terrainLin[0] * 1.12),
        Math.min(1, terrainLin[1] * 1.12),
        Math.min(1, terrainLin[2] * 1.06),
      )
    : tintLin;
  for (const [lu, lv] of hull) {
    const t = 1 - lv;
    const s = 2 * lu - 1;
    dst.positions.push(cx + dx * s, cy + height * t, cz + dz * s);
    dst.normals.push(nx, ny, nz);
    dst.uvs.push(u0 + (u1 - u0) * lu, v0 + (v1 - v0) * lv);
    dst.uv1.push(packedUv1X, spec.sway ? Math.round(t * 32) / 32 : 0);
    const blend = spec.tintByGround ? t : Math.min(1, t * 1.65);
    const vertTint = linearFactor(
      Math.min(1, rootColor[0] + (tipColor[0] - rootColor[0]) * blend),
      Math.min(1, rootColor[1] + (tipColor[1] - rootColor[1]) * blend),
      Math.min(1, rootColor[2] + (tipColor[2] - rootColor[2]) * blend),
    );
    dst.colors.corner(vertTint, 1, 1);
  }
  for (let i = 1; i < hull.length - 1; i += 1) {
    dst.indices.push(base, base + i, base + i + 1);
  }
};

const appendCrossedQuads = (
  dst: FloraEmitTarget,
  cx: number,
  cy: number,
  cz: number,
  width: number,
  height: number,
  yaw: number,
  phase01: number,
  spec: FloraSpecies,
  terrainLin: LinearRgb,
): void => {
  const tintLin = toLinear(srgb(spec.tint[0], spec.tint[1], spec.tint[2]));
  for (let q = 0; q < spec.quads; q += 1) {
    pushFloraHull(
      dst,
      cx,
      cy,
      cz,
      width,
      height,
      yaw + (q * Math.PI) / spec.quads,
      phase01,
      spec,
      tintLin,
      terrainLin,
    );
  }
};

const resolveCellTuftCount = (
  profile: BiomeFloraProfile,
  floraDensity: number,
  patchLush: number,
  hash: number,
  isYard: boolean,
): number => {
  const prob = Math.min(
    0.95,
    profile.density * (isYard ? 1 : 0.78 + patchLush * 0.32) * floraDensity,
  );
  return (hash & 0xffff) / 65536 < prob ? 1 : 0;
};

const emitFloraTufts = (
  dst: FloraEmitTarget,
  wx: number,
  h: number,
  wz: number,
  stepM: number,
  seed: number,
  profile: BiomeFloraProfile,
  floraDensity: number,
  terrainLin: LinearRgb,
  patchLush: number,
  isYard: boolean,
  edgeClamp: boolean,
): void => {
  if (dst.positions.length / 3 >= MAX_CHUNK_FLORA_VERTS) return;
  const hash = worldBlockHash(Math.floor(wx), h, Math.floor(wz), seed + 7919);
  const totalTufts = resolveCellTuftCount(profile, floraDensity, patchLush, hash, isYard);
  if (totalTufts <= 0) return;
  const maxWidth = (edgeClamp ? 0.92 : 1.18) * stepM;
  const jitter = (edgeClamp ? 0.03 : 0.06) * stepM;
  for (let t = 0; t < totalTufts; t += 1) {
    const th = worldBlockHash(Math.floor(wx), h + t * 17, Math.floor(wz), seed + 31337);
    const spec = pickSpecies(profile.species, ((th >>> 16) & 0xff) / 255);
    const w = Math.min(maxWidth, spec.wMin + (spec.wMax - spec.wMin) * (((th >>> 24) & 0xf) / 15));
    const ox = (((th & 0xff) / 255) * 2 - 1) * jitter;
    const oz = ((((th >>> 8) & 0xff) / 255) * 2 - 1) * jitter;
    const ht = spec.hMin + (spec.hMax - spec.hMin) * (((th >>> 28) & 0xf) / 15);
    const yaw = (((th >>> 4) & 0xfff) / 4096) * Math.PI;
    const [cx, cy, cz] = [wx + ox, h - 0.03, wz + oz];
    const rawPhase = cx * 0.11 + cz * 0.08 + (((th >>> 12) & 0xff) / 255) * 0.18;
    const phase01 = 0.001 + 0.998 * (rawPhase - Math.floor(rawPhase));
    appendCrossedQuads(dst, cx, cy, cz, w, ht, yaw, phase01, spec, terrainLin);
  }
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
  return { profile, patchMeadow, isYard };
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
  const { profile, patchMeadow, isYard } = resolveColumnProfile(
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
  emitFloraTufts(
    ctx.dst,
    wx,
    h,
    wz,
    stepM,
    scratch.seed,
    profile,
    ctx.floraDensity,
    toLinear(srgb(sr / 255, sg / 255, sb / 255)),
    patchMeadow,
    isYard,
    edgeClamp || nearAnyExclusion(wx, wz, stepM, ctx.exclusions),
  );
};

/**
 * Generates tight 5-6v alpha-cutout ground flora for one LOD0 chunk (`null` when empty or `floraDensity <= 0`).
 * Strictly excludes buildings, door approaches, roads, plazas, bridges, sheer cliffs (`>=3m`), and water;
 * emits clumped ecological drifts with root-albedo and AO grounding right onto 1-2m terraced hillsides.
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
