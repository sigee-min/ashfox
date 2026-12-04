import type { WorldBiomeId, WorldProduct } from '../../../../compiler/world/contract';
import { WORLD_BIOME_IDS } from '../../../../compiler/world/contract';
import { placementLocalOffset } from '../../../../compiler/world/footprint';
import { srgb, toLinear } from '../../../../textures/colorSpace';
import { createVertexColorWriter, type LinearVertexColors } from '../../../../textures/vertexColor';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive } from '../mesh/primitive';
import { atlasTileIndex } from './worldAtlas';
import { worldBlockHash } from './worldBlockHash';
import { columnGridIndex, isWetColumn, type ChunkColumnScratch } from './worldColumns';
import { floraCellUvRect, type FloraCellId } from './worldFloraTex';
import { sampleAoColumn } from './worldTerrainAo';

export interface FloraMeshBuffer {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: LinearVertexColors;
  readonly indices: number[];
}

interface FloraSpecies {
  readonly cell: FloraCellId;
  readonly weight: number;
  readonly wMin: number;
  readonly wMax: number;
  readonly hMin: number;
  readonly hMax: number;
  readonly quads: 2 | 3;
  readonly tint: readonly [number, number, number];
}

interface BiomeFloraProfile {
  readonly density: number;
  readonly species: readonly FloraSpecies[];
}

const sp = (
  cell: FloraCellId,
  weight: number,
  wMin: number,
  wMax: number,
  hMin: number,
  hMax: number,
  quads: 2 | 3,
  tint: readonly [number, number, number],
): FloraSpecies => ({ cell, weight, wMin, wMax, hMin, hMax, quads, tint });

const SHORELINE_PROFILE: BiomeFloraProfile = {
  density: 0.62,
  species: [
    sp('cattail_reeds', 46, 0.65, 0.95, 0.78, 1.32, 3, [0.95, 0.98, 0.92]),
    sp('tall_grass', 34, 0.65, 0.95, 0.55, 0.92, 2, [0.84, 0.96, 0.74]),
    sp('short_tuft', 20, 0.55, 0.85, 0.34, 0.56, 2, [0.86, 0.96, 0.78]),
  ],
};

const TEMPERATE_GRASS_PROFILE: BiomeFloraProfile = {
  density: 0.44,
  species: [
    sp('tall_grass', 46, 0.62, 0.92, 0.48, 0.84, 2, [0.84, 0.96, 0.72]),
    sp('short_tuft', 30, 0.55, 0.82, 0.3, 0.52, 2, [0.88, 0.98, 0.76]),
    sp('wildflower_warm', 12, 0.56, 0.8, 0.42, 0.68, 2, [0.98, 0.98, 0.94]),
    sp('wildflower_cool', 12, 0.56, 0.8, 0.42, 0.68, 2, [0.98, 0.98, 0.98]),
  ],
};

const TEMPERATE_FOREST_PROFILE: BiomeFloraProfile = {
  density: 0.48,
  species: [
    sp('fern', 38, 0.68, 1.0, 0.46, 0.82, 3, [0.78, 0.92, 0.72]),
    sp('tall_grass', 26, 0.6, 0.88, 0.44, 0.76, 2, [0.76, 0.9, 0.68]),
    sp('short_tuft', 20, 0.54, 0.8, 0.3, 0.5, 2, [0.8, 0.92, 0.72]),
    sp('mushroom', 16, 0.44, 0.66, 0.28, 0.44, 2, [0.98, 0.96, 0.94]),
  ],
};

const TROPICAL_PROFILE: BiomeFloraProfile = {
  density: 0.52,
  species: [
    sp('fern', 40, 0.72, 1.05, 0.55, 0.95, 3, [0.72, 0.96, 0.68]),
    sp('tall_grass', 32, 0.65, 0.95, 0.54, 0.92, 2, [0.74, 0.96, 0.66]),
    sp('wildflower_warm', 16, 0.58, 0.82, 0.44, 0.7, 2, [1.0, 0.96, 0.92]),
    sp('glow_frond', 12, 0.58, 0.84, 0.46, 0.76, 2, [0.95, 1.0, 0.98]),
  ],
};

const TUNDRA_PROFILE: BiomeFloraProfile = {
  density: 0.22,
  species: [
    sp('alpine_sedge', 65, 0.5, 0.76, 0.3, 0.52, 2, [0.88, 0.94, 0.88]),
    sp('short_tuft', 23, 0.48, 0.72, 0.26, 0.44, 2, [0.84, 0.9, 0.78]),
    sp('wildflower_cool', 12, 0.46, 0.68, 0.32, 0.5, 2, [0.96, 0.98, 1.0]),
  ],
};

const SAVANNA_PROFILE: BiomeFloraProfile = {
  density: 0.28,
  species: [
    sp('arid_scrub', 46, 0.56, 0.84, 0.38, 0.66, 2, [0.98, 0.94, 0.82]),
    sp('tall_grass', 40, 0.58, 0.86, 0.44, 0.78, 2, [0.94, 0.88, 0.62]),
    sp('short_tuft', 14, 0.5, 0.76, 0.28, 0.46, 2, [0.92, 0.88, 0.66]),
  ],
};

const ARID_PROFILE: BiomeFloraProfile = {
  density: 0.08,
  species: [
    sp('arid_scrub', 74, 0.52, 0.8, 0.34, 0.62, 2, [1.0, 0.95, 0.86]),
    sp('alpine_sedge', 26, 0.46, 0.7, 0.26, 0.44, 2, [0.92, 0.9, 0.76]),
  ],
};

const FLORA_PALETTE: Readonly<Partial<Record<WorldBiomeId, BiomeFloraProfile>>> = {
  temperate_grass: TEMPERATE_GRASS_PROFILE,
  temperate_forest: TEMPERATE_FOREST_PROFILE,
  tropical_rainforest: TROPICAL_PROFILE,
  tundra: TUNDRA_PROFILE,
  savanna: SAVANNA_PROFILE,
  beach_sand: ARID_PROFILE,
  desert_sand: ARID_PROFILE,
};

interface ExclusionBox {
  readonly cx: number;
  readonly cz: number;
  readonly halfW: number;
  readonly halfD: number;
  readonly facingDeg: number;
}

const COBBLE_ROAD_IDX = atlasTileIndex('cobble_road');
const DIRT_PATH_IDX = atlasTileIndex('dirt_path');

const pushBoxInRange = (
  boxes: ExclusionBox[],
  originX: number,
  originZ: number,
  spanM: number,
  cx: number,
  cz: number,
  halfW: number,
  halfD: number,
  facingDeg: number,
): void => {
  const r = Math.hypot(halfW, halfD) + 1.5;
  if (
    cx + r < originX ||
    cx - r > originX + spanM ||
    cz + r < originZ ||
    cz - r > originZ + spanM
  ) {
    return;
  }
  boxes.push({ cx, cz, halfW, halfD, facingDeg });
};

const collectChunkExclusions = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
): readonly ExclusionBox[] => {
  const boxes: ExclusionBox[] = [];
  const add = (cx: number, cz: number, hw: number, hd: number, deg: number) =>
    pushBoxInRange(boxes, originX, originZ, spanM, cx, cz, hw, hd, deg);
  for (const b of product.bridges) {
    const deg = (Math.atan2(b.direction[0], b.direction[1]) * 180) / Math.PI;
    add(b.position[0], b.position[2], b.width * 0.5 + 1, b.span * 0.5 + 1, deg);
  }
  for (const s of product.settlements) {
    for (const p of s.village?.plinths ?? []) {
      add(
        p.center[0],
        p.center[1],
        p.footprint[0] * 0.5 + 0.8,
        p.footprint[1] * 0.5 + 0.8,
        p.facingDeg,
      );
    }
    for (const m of s.village?.exclusionMasks ?? []) {
      if (m.kind !== 'garden')
        add(m.center[0], m.center[1], m.halfSize[0] + 0.5, m.halfSize[1] + 0.5, m.rotationDeg);
    }
    for (const pl of s.placements) {
      add(
        pl.position[0],
        pl.position[2],
        pl.footprint[0] * 0.5 + 0.8,
        pl.footprint[1] * 0.5 + 0.8,
        pl.facingDeg,
      );
    }
  }
  return boxes;
};

const insideAnyBox = (x: number, z: number, boxes: readonly ExclusionBox[]): boolean => {
  for (const box of boxes) {
    const [lx, lz] = placementLocalOffset(
      {
        position: [box.cx, 0, box.cz],
        facingDeg: box.facingDeg,
        footprint: [box.halfW * 2, box.halfD * 2],
      },
      x,
      z,
    );
    if (Math.abs(lx) <= box.halfW && Math.abs(lz) <= box.halfD) return true;
  }
  return false;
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

const pickSpecies = (species: readonly FloraSpecies[], u: number): FloraSpecies => {
  let total = 0;
  for (const s of species) total += s.weight;
  let acc = u * total;
  for (const s of species) {
    acc -= s.weight;
    if (acc <= 0) return s;
  }
  return species[species.length - 1]!;
};

interface FloraEmitTarget {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly indices: number[];
  readonly colors: ReturnType<typeof createVertexColorWriter>;
}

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
  const [u0, v0, u1, v1] = floraCellUvRect(spec.cell);
  const tintLin = toLinear(srgb(spec.tint[0], spec.tint[1], spec.tint[2]));
  for (let q = 0; q < spec.quads; q += 1) {
    const angle = yaw + (q * Math.PI) / spec.quads;
    const dx = Math.cos(angle) * width * 0.5;
    const dz = Math.sin(angle) * width * 0.5;
    const nx = -Math.sin(angle) * 0.25;
    const nz = Math.cos(angle) * 0.25;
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
    dst.normals.push(nx, 0.968, nz, nx, 0.968, nz, nx, 0.968, nz, nx, 0.968, nz);
    dst.uvs.push(u0, v1, u1, v1, u1, v0, u0, v0);
    dst.uv1.push(0, 0, 0, 0, 0, 1, 0, 1);
    dst.colors.corner(tintLin, 0.6, 1);
    dst.colors.corner(tintLin, 0.6, 1);
    dst.colors.corner(tintLin, 1.0, 1);
    dst.colors.corner(tintLin, 1.0, 1);
    dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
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
  const profile = nearWater
    ? SHORELINE_PROFILE
    : FLORA_PALETTE[WORLD_BIOME_IDS[scratch.biomes[cellIdx]!]!];
  if (profile) emitFloraTufts(dst, wx, h, wz, stepM, scratch.seed, profile, floraDensity);
};

/**
 * Generates crossed-quad 2.5D ground flora for one LOD0 chunk (`null` when empty or `floraDensity <= 0`).
 * Never touches terrain, roads, bridges, village plinths, steep cliffs, or underwater columns.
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
