import type {
  WorldLandUse,
  WorldLandUseMask,
  WorldProduct,
} from '../../../../compiler/world/contract';
import { WORLD_BIOME_IDS } from '../../../../compiler/world/contract';
import {
  isFloraHardExcludedLandUse,
  landUseAt,
  resolveWorldLandUse,
} from '../../../../compiler/world/landUse';
import { srgb, toLinear, type LinearRgb } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive } from '../mesh/primitive';
import { atlasTileIndex } from './worldAtlas';
import { worldBlockHash } from './worldBlockHash';
import { columnGridIndex, isWetColumn, type ChunkColumnScratch } from './worldColumns';
import {
  FLORA_PALETTE,
  SHORELINE_PROFILE,
  VILLAGE_YARD_PROFILE,
  collectChunkExclusions,
  insideAnyBox,
  pickSpecies,
  type BiomeFloraProfile,
  type ExclusionBox,
  type FloraSpecies,
} from './worldFloraData';
import { floraCellUvRect } from './worldFloraTex';
import { sampleAoColumn } from './worldTerrainAo';

export interface FloraMeshBuffer {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: LinearVertexColors;
  readonly indices: number[];
}

const COBBLE_ROAD_IDX = atlasTileIndex('cobble_road');
const DIRT_PATH_IDX = atlasTileIndex('dirt_path');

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
): { readonly steep: boolean; readonly nearWater: boolean } => {
  let steep = false;
  let nearWater = false;
  for (const [dx, dz] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const nx = lx + dx;
    const nz = lz + dz;
    let nh: number;
    let wet: boolean;
    let wt: number;
    if (nx >= 0 && nz >= 0 && nx < n && nz < n) {
      const nIdx = nz * n + nx;
      nh = scratch.heights[nIdx]!;
      wt = scratch.waterTops[nIdx]!;
      wet = isWetColumn(nh, wt);
    } else {
      const sample = sampleAoColumn(
        product,
        originX + (nx + 0.5) * stepM,
        originZ + (nz + 0.5) * stepM,
        stepM,
      );
      nh = sample.height;
      wt = sample.waterTop;
      wet = sample.wet;
    }
    if (nh > -1e5 && Math.abs(nh - h) >= 2) steep = true;
    if (wet && wt >= h - 1.25) nearWater = true;
  }
  return { steep, nearWater };
};

interface FloraEmitTarget {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly indices: number[];
  readonly colors: ReturnType<typeof createVertexColorWriter>;
}

const SPHERICAL_FACE_BIAS = 0.04;
const SPHERICAL_NORM_LEN = Math.hypot(0.2, 0.98, SPHERICAL_FACE_BIAS);
const SPHERICAL_NY = 0.98 / SPHERICAL_NORM_LEN;
const SPHERICAL_RADIAL = 0.2 / SPHERICAL_NORM_LEN;
const SPHERICAL_FACE = SPHERICAL_FACE_BIAS / SPHERICAL_NORM_LEN;

const pushFloraQuad = (
  dst: FloraEmitTarget,
  cx: number,
  cy: number,
  cz: number,
  width: number,
  height: number,
  angle: number,
  uvRect: readonly [number, number, number, number],
  tintLin: LinearRgb,
  sway: boolean,
): void => {
  const [u0, v0, u1, v1] = uvRect;
  const [ca, sa] = [Math.cos(angle), Math.sin(angle)];
  const [dx, dz] = [ca * width * 0.5, sa * width * 0.5];
  const [nx, nz] = [ca * SPHERICAL_RADIAL, sa * SPHERICAL_RADIAL];
  const [fx, fz] = [-sa * SPHERICAL_FACE, ca * SPHERICAL_FACE];
  const base = dst.positions.length / 3;
  dst.positions.push(
    cx - dx,
    cy,
    cz - dz,
    cx + dx,
    cy,
    cz + dz,
    cx + dx,
    cy + height,
    cz + dz,
    cx - dx,
    cy + height,
    cz - dz,
  );
  dst.normals.push(
    -nx + fx,
    SPHERICAL_NY,
    -nz + fz,
    nx + fx,
    SPHERICAL_NY,
    nz + fz,
    nx + fx,
    SPHERICAL_NY,
    nz + fz,
    -nx + fx,
    SPHERICAL_NY,
    -nz + fz,
  );
  dst.uvs.push(u0, v1, u1, v1, u1, v0, u0, v0);
  const swayTip = sway ? 1 : 0;
  dst.uv1.push(0, 0, 0, 0, 0, swayTip, 0, swayTip);
  dst.colors.corner(tintLin, sway ? 0.72 : 0.85, 1);
  dst.colors.corner(tintLin, sway ? 0.72 : 0.85, 1);
  dst.colors.corner(tintLin, 1.0, 1);
  dst.colors.corner(tintLin, 1.0, 1);
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const appendCrossedQuads = (
  dst: FloraEmitTarget,
  cx: number,
  cy: number,
  cz: number,
  width: number,
  height: number,
  yaw: number,
  spec: FloraSpecies,
): void => {
  const uvRect = floraCellUvRect(spec.cell);
  const tintLin = toLinear(srgb(spec.tint[0], spec.tint[1], spec.tint[2]));
  for (let q = 0; q < spec.quads; q += 1) {
    pushFloraQuad(
      dst,
      cx,
      cy,
      cz,
      width,
      height,
      yaw + (q * Math.PI) / spec.quads,
      uvRect,
      tintLin,
      spec.sway,
    );
  }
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
): void => {
  const prob = profile.density * floraDensity;
  const count = Math.floor(prob);
  const hash = worldBlockHash(Math.floor(wx), h, Math.floor(wz), seed + 7919);
  const totalTufts = count + ((hash & 0xffff) / 65536 < prob - count ? 1 : 0);
  for (let t = 0; t < totalTufts; t += 1) {
    const th = worldBlockHash(Math.floor(wx), h + t * 17, Math.floor(wz), seed + 31337);
    const spec = pickSpecies(profile.species, ((th >>> 16) & 0xff) / 255);
    const w = Math.min(
      0.88 * stepM,
      spec.wMin + (spec.wMax - spec.wMin) * (((th >>> 24) & 0xf) / 15),
    );
    const maxOff = Math.max(0, 0.46 * stepM - w * 0.5);
    const ox = (((th & 0xff) / 255) * 2 - 1) * maxOff;
    const oz = ((((th >>> 8) & 0xff) / 255) * 2 - 1) * maxOff;
    const ht = spec.hMin + (spec.hMax - spec.hMin) * (((th >>> 28) & 0xf) / 15);
    const yaw = (((th >>> 4) & 0xff) / 255) * Math.PI;
    appendCrossedQuads(dst, wx + ox, h - 0.02, wz + oz, w, ht, yaw, spec);
  }
};

const allowedFloraLandUse = (
  landUse: WorldLandUseMask,
  wx: number,
  wz: number,
  stepM: number,
): WorldLandUse | null => {
  const center = landUseAt(landUse, wx, wz);
  if (isFloraHardExcludedLandUse(center)) return null;
  const r = 0.5 * stepM;
  for (let oz = -1; oz <= 1; oz += 1) {
    for (let ox = -1; ox <= 1; ox += 1) {
      if (ox === 0 && oz === 0) continue;
      if (isFloraHardExcludedLandUse(landUseAt(landUse, wx + ox * r, wz + oz * r))) return null;
    }
  }
  return center;
};

const emitColumnFlora = (
  dst: FloraEmitTarget,
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  lx: number,
  lz: number,
  floraDensity: number,
  exclusions: readonly ExclusionBox[],
  landUse: WorldLandUseMask,
): void => {
  const cellIdx = lz * n + lx;
  const h = scratch.heights[cellIdx]!;
  const wt = scratch.waterTops[cellIdx]!;
  const tile = scratch.tiles[cellIdx]!;
  const hf = product.heightfield;
  if (isWetColumn(h, wt) || h <= hf.seaLevel || scratch.flags[cellIdx] === 1) return;
  if (tile === COBBLE_ROAD_IDX || tile === DIRT_PATH_IDX) return;
  const wx = originX + (lx + 0.5) * stepM;
  const wz = originZ + (lz + 0.5) * stepM;
  const lu = allowedFloraLandUse(landUse, wx, wz, stepM);
  if (lu === null) return;
  const gIdx = columnGridIndex(hf, wx, wz);
  if (hf.roadMask[gIdx]! >= 0.12 || hf.waterLevel[gIdx]! > h + 0.02) return;
  if (hf.normals[gIdx * 3 + 1]! < 0.78 || insideAnyBox(wx, wz, exclusions)) return;
  const { steep, nearWater } = hasSteepOrWetNeighbor(
    product,
    scratch,
    n,
    originX,
    originZ,
    stepM,
    lx,
    lz,
    h,
  );
  if (steep) return;
  const profile =
    lu === 'village_yard'
      ? VILLAGE_YARD_PROFILE
      : nearWater
        ? SHORELINE_PROFILE
        : FLORA_PALETTE[WORLD_BIOME_IDS[scratch.biomes[cellIdx]!]!];
  if (profile) emitFloraTufts(dst, wx, h, wz, stepM, scratch.seed, profile, floraDensity);
};

/**
 * Generates crossed-quad 2.5D ground flora for one LOD0 chunk (`null` when empty or `floraDensity <= 0`).
 * Strictly excludes buildings, door approaches, roads, plazas, bridges, cliffs, and water; emits
 * low tufts and wildflowers on unpaved `village_yard` grass.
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
  const exclusions = collectChunkExclusions(product, originX, originZ, n * stepM);
  const landUse = resolveWorldLandUse(product);
  for (let lz = 0; lz < n; lz += 1) {
    for (let lx = 0; lx < n; lx += 1) {
      emitColumnFlora(
        dst,
        product,
        scratch,
        n,
        originX,
        originZ,
        stepM,
        lx,
        lz,
        floraDensity,
        exclusions,
        landUse,
      );
    }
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
  extras: {
    ashfoxFlora: {
      windSway: true,
      swayAmplitude: 0.08,
      swayFrequency: 1.6,
    },
  },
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
