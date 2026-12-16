/**
 * Species-specific crown-lobe leaf cluster mesher, canopy skylight attenuation,
 * and canonical `world_leaf_block` glTF material & quantized primitive compiler.
 */
import { FOLIAGE_CUTOFF } from '../../../../../../library/sdk/spec/foliage';
import { compareText } from '@ashfox/internal-contracts';
import type { SurfaceCatalog } from '../../../../compiler/surface/surfaceLookup';
import {
  emitCrownClusterMesh,
  type CrownSpeciesMaterialInfo,
  type CrownVertexOcclusion,
} from '../../../../compiler/tree/crownClusterMesh';
import { transformVariantLobeToWorld, type CrownLobe } from '../../../../compiler/tree/crownLobes';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { worldBlockHash } from '../../../../compiler/world/worldBlockHash';
import { srgbFromHex, toLinear } from '../../../../textures/colorSpace';
import type { LinearVertexColors } from '../../../../textures/vertexColor';
import type { GltfMaterial, GltfPrimitive } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileGltfPrimitive, lightBakeStream } from '../mesh/primitive';
import { computeOrthogonalTangents } from '../mesh/tangent';
import { normalizePositionsWithBounds, type PositionBounds } from '../mesh/vertexLayout';
import { sourceTable } from './surfaceRegistry';
import { getLayerLocal, type ChunkVoxelVolume } from './worldChunkVolume';
import {
  getLeafLocal,
  hasSubVoxelLocal,
  leafVoxelIndex,
  type ChunkLeafVolume,
} from './worldLeafVolume';
import { sampleQuadLightBake, type LightBakeField } from './worldLightBake';
import { getChunkBlockProps, type BlockPropEntry } from './worldTreeIndex';

export interface LeafBlockMeshBuffer {
  readonly positions: number[];
  readonly normals: number[];
  readonly uvs: number[];
  readonly uv1: number[];
  readonly colors: LinearVertexColors;
  /** `_LIGHT_ST` bytes, 4 per vertex; empty when no light field was baked. */
  readonly lightBake: number[];
  readonly indices: number[];
}

const SPECIES_ASPECT: Readonly<Record<string, number>> = {
  willow_leaves: 0.72,
  moss_vine_leaves: 0.75,
  conifer_leaves: 1.18,
  spruce_leaves: 1.18,
  spruce_snow_leaves: 1.18,
  acacia_leaves: 1.25,
  palm_leaves: 1.2,
};

/** Every catalog bark layer: canopy shade passes down through trunks and limbs. */
const attenuateSkyColumn = (
  wood: ReadonlySet<number>,
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  base: number,
  h: number,
): void => {
  let shadeDrop = 0;
  for (let ly = h - 1; ly >= 0; ly -= 1) {
    const idx = base + ly;
    if (lv.cells[idx]! > 0) {
      shadeDrop = Math.min(108, shadeDrop + 32);
      continue;
    }
    const solidCode = vol.layers[idx]!;
    if (solidCode !== 0 && !wood.has(solidCode - 1)) {
      shadeDrop = 0;
      continue;
    }
    if (shadeDrop <= 0 || solidCode !== 0) continue;
    const cur = vol.skyLight[idx]!;
    if (cur > 96) vol.skyLight[idx] = Math.min(cur, Math.max(96, cur - shadeDrop));
  }
};

const hasCoarseLeafCell = (
  lv: ChunkLeafVolume,
  factor: number,
  cx: number,
  ly: number,
  cz: number,
): boolean => {
  const x0 = Math.max(0, cx * factor);
  const x1 = Math.min(lv.n, x0 + factor);
  const z0 = Math.max(0, cz * factor);
  const z1 = Math.min(lv.n, z0 + factor);
  const y0 = Math.max(0, ly * factor);
  const y1 = Math.min(lv.height, y0 + factor);
  for (let z = z0; z < z1; z += 1) {
    for (let x = x0; x < x1; x += 1) {
      for (let y = y0; y < y1; y += 1) {
        if (getLeafLocal(lv, x, y, z) > 0) return true;
      }
    }
  }
  return false;
};

const attenuateSkyColumnCoarse = (
  wood: ReadonlySet<number>,
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  factor: number,
  cx: number,
  cz: number,
): void => {
  const base = ((cz + 1) * vol.stride + (cx + 1)) * vol.height;
  let shadeDrop = 0;
  for (let ly = vol.height - 1; ly >= 0; ly -= 1) {
    const idx = base + ly;
    if (hasCoarseLeafCell(lv, factor, cx, ly, cz)) {
      shadeDrop = Math.min(108, shadeDrop + 32);
      continue;
    }
    const solidCode = vol.layers[idx]!;
    if (solidCode !== 0 && !wood.has(solidCode - 1)) {
      shadeDrop = 0;
      continue;
    }
    if (shadeDrop <= 0 || solidCode !== 0) continue;
    const cur = vol.skyLight[idx]!;
    if (cur > 96) vol.skyLight[idx] = Math.min(cur, Math.max(96, cur - shadeDrop));
  }
};

/**
 * Attenuates `vol.skyLight` beneath leaf columns BEFORE terrain lighting bakes so forest floors
 * receive genuine dappled canopy shade without ever brightening caves or bleeding through ground.
 */
export const attenuateSkyLightUnderLeaves = (
  vol: ChunkVoxelVolume,
  lv: ChunkLeafVolume,
  factor = 1,
): void => {
  if (lv.count === 0) return;
  const wood = vol.surface.bark;
  if (factor > 1) {
    for (let cz = 0; cz < vol.n; cz += 1) {
      for (let cx = 0; cx < vol.n; cx += 1) {
        attenuateSkyColumnCoarse(wood, vol, lv, factor, cx, cz);
      }
    }
    return;
  }
  const s = vol.stride;
  const h = vol.height;
  for (let pz = 0; pz < s; pz += 1) {
    for (let px = 0; px < s; px += 1) {
      attenuateSkyColumn(wood, vol, lv, leafVoxelIndex(lv, px, 0, pz), h);
    }
  }
};

const clampCoord = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

const isOwnedByChunk = (
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  spanM: number,
  worldHalf: number,
): boolean => {
  const eps = 1e-4;
  const ox = clampCoord(cx, -worldHalf, worldHalf - eps);
  const oz = clampCoord(cz, -worldHalf, worldHalf - eps);
  return ox >= originX && ox < originX + spanM && oz >= originZ && oz < originZ + spanM;
};

const fallbackVariantLobes = (
  entry: BlockPropEntry,
  leavesCodes: ReadonlyMap<string, number>,
): readonly CrownLobe[] => {
  const { variant } = entry.stamp;
  const buckets = new Map<
    string,
    {
      minX: number;
      maxX: number;
      minY: number;
      maxY: number;
      minZ: number;
      maxZ: number;
      sp: string;
    }
  >();
  for (let i = 0; i < variant.cells.length; i += 4) {
    const sp = variant.palette[variant.cells[i + 3]!]!;
    if (!leavesCodes.has(sp)) continue;
    const [lx, ly, lz] = [variant.cells[i]!, variant.cells[i + 1]!, variant.cells[i + 2]!];
    const key = `${sp}:${Math.floor(lx / 4)}:${Math.floor(ly / 4)}:${Math.floor(lz / 4)}`;
    const cur = buckets.get(key);
    if (cur) {
      cur.minX = Math.min(cur.minX, lx);
      cur.maxX = Math.max(cur.maxX, lx);
      cur.minY = Math.min(cur.minY, ly);
      cur.maxY = Math.max(cur.maxY, ly);
      cur.minZ = Math.min(cur.minZ, lz);
      cur.maxZ = Math.max(cur.maxZ, lz);
    } else {
      buckets.set(key, { minX: lx, maxX: lx, minY: ly, maxY: ly, minZ: lz, maxZ: lz, sp });
    }
  }
  return [...buckets.keys()].sort(compareText).map((key, idx) => {
    const b = buckets.get(key)!;
    return {
      center: [(b.minX + b.maxX) * 0.5, (b.minY + b.maxY) * 0.5 + 0.5, (b.minZ + b.maxZ) * 0.5],
      extent: [
        Math.max(0.85, (b.maxX - b.minX + 1) * 0.5 + 0.25),
        Math.max(0.85, (b.maxY - b.minY + 1) * 0.5 + 0.25),
        Math.max(0.85, (b.maxZ - b.minZ + 1) * 0.5 + 0.25),
      ],
      orientation: [0, 0, 0, 1],
      species: b.sp,
      treeId: 0,
      lobeIndex: idx,
      baseY: 0,
      density: 0.84,
      droopM: 0,
    };
  });
};

/**
 * Collects every world-space `CrownLobe` owned by chunk `[originX, originX + spanM) × [originZ, originZ + spanM)`.
 * Each lobe is owned by exactly one chunk (by its clamped center), eliminating seam duplicates and splits.
 */
const collectChunkCrownLobes = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
): readonly CrownLobe[] => {
  const entries = getChunkBlockProps(product, originX, originZ);
  if (entries.length === 0) return [];
  const half = product.heightfield.size * 0.5;
  const worldSeed = product.source.terrain.seed;
  const leafCodes = sourceTable(product).leaves.codes;
  const out: CrownLobe[] = [];
  for (const e of entries) {
    const srcLobes = e.stamp.variant.lobes ?? fallbackVariantLobes(e, leafCodes);
    if (srcLobes.length === 0) continue;
    const treeId = worldBlockHash(
      Math.round(e.x * 2),
      Math.round(e.groundY),
      Math.round(e.z * 2),
      worldSeed ^ 0x2617,
    );
    for (const lobe of srcLobes) {
      const worldLobe = transformVariantLobeToWorld(
        lobe,
        e.x,
        e.groundY,
        e.z,
        e.stamp.yEmbed,
        e.stamp.rotSteps,
        e.stamp.mirrorX,
        treeId,
      );
      if (isOwnedByChunk(worldLobe.center[0], worldLobe.center[2], originX, originZ, spanM, half)) {
        out.push(worldLobe);
      }
    }
  }
  return out;
};

const sampleWorldOcclusion = (
  vol: ChunkVoxelVolume,
  wx: number,
  wy: number,
  wz: number,
): CrownVertexOcclusion => {
  const cx = Math.floor((wx - vol.originX) / vol.stepM);
  const ly = Math.floor((wy - vol.minY) / vol.stepY);
  const cz = Math.floor((wz - vol.originZ) / vol.stepM);
  const px = clampCoord(cx + 1, 0, vol.stride - 1);
  const pz = clampCoord(cz + 1, 0, vol.stride - 1);
  const ply = clampCoord(ly, 0, vol.height - 1);
  const sky = vol.skyLight[(pz * vol.stride + px) * vol.height + ply]! / 255;
  let blocked = false;
  let contactDark = 1;
  if (cx >= -1 && cx <= vol.n && cz >= -1 && cz <= vol.n && ly >= 0 && ly < vol.height) {
    const layer = getLayerLocal(vol, cx, ly, cz);
    if (
      (layer >= 0 && vol.surfaceFlags[layer]?.architecture) ||
      hasSubVoxelLocal(vol, cx, ly, cz)
    ) {
      blocked = true;
    }
    const dirs = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 0],
      [0, -1, 0],
      [0, 0, 1],
      [0, 0, -1],
    ] as const;
    for (const [dx, dy, dz] of dirs) {
      const nLayer = getLayerLocal(vol, cx + dx, ly + dy, cz + dz);
      if (nLayer >= 0) {
        contactDark = 0.78;
        break;
      }
    }
  }
  return { sky, contactDark, blocked };
};

const buildSpeciesInfoResolver = (catalog: SurfaceCatalog) => {
  const table = sourceTable(catalog);
  const { cols, rows, tilePx } = table.draftSpec;
  const inset = 0.5 / tilePx;
  const cache = new Map<string, CrownSpeciesMaterialInfo | null>();
  return (species: string): CrownSpeciesMaterialInfo | null => {
    const hit = cache.get(species);
    if (hit !== undefined) return hit;
    const code = table.leaves.codes.get(species);
    if (!code) {
      cache.set(species, null);
      return null;
    }
    const slot = table.leaves.slots[code - 1]!;
    const x = slot % cols;
    const y = Math.floor(slot / cols);
    const ramp = table.records[slot]!.recipe.value.ramp;
    const hex = ramp[Math.floor(ramp.length / 2)]!;
    const info: CrownSpeciesMaterialInfo = {
      rect: [
        (x + inset) / cols,
        (y + inset) / rows,
        (x + 1 - inset) / cols,
        (y + 1 - inset) / rows,
      ],
      meanLinearRgb: toLinear(srgbFromHex(hex)),
      aspect: SPECIES_ASPECT[species],
    };
    cache.set(species, info);
    return info;
  };
};

const bakeClusterLight = (
  positions: readonly number[],
  normals: readonly number[],
  light: LightBakeField | undefined,
): number[] => {
  if (!light) return [];
  const lightBake: number[] = [];
  const vertCount = positions.length / 3;
  for (let base = 0; base < vertCount; base += 4) {
    const nBase = base * 3;
    const nx =
      (normals[nBase]! + normals[nBase + 3]! + normals[nBase + 6]! + normals[nBase + 9]!) * 0.25;
    const ny =
      (normals[nBase + 1]! + normals[nBase + 4]! + normals[nBase + 7]! + normals[nBase + 10]!) *
      0.25;
    const nz =
      (normals[nBase + 2]! + normals[nBase + 5]! + normals[nBase + 8]! + normals[nBase + 11]!) *
      0.25;
    const len = Math.hypot(nx, ny, nz) || 1;
    sampleQuadLightBake(light, positions, [nx / len, ny / len, nz / len], lightBake, nBase);
  }
  return lightBake;
};

/**
 * Emits a species-specific crown cluster mesh directly from explicit `CrownLobe` records.
 */
const emitCrownMeshFromLobes = (
  catalog: SurfaceCatalog,
  lobes: readonly CrownLobe[],
  lod: 0 | 1 | 2,
  sampleOcclusion?: (x: number, y: number, z: number) => CrownVertexOcclusion,
  light?: LightBakeField,
): LeafBlockMeshBuffer | null => {
  if (lobes.length === 0) return null;
  const mesh = emitCrownClusterMesh(lobes, {
    lod,
    colorChannels: 4,
    resolveSpecies: buildSpeciesInfoResolver(catalog),
    sampleOcclusion,
  });
  if (!mesh) return null;
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    uvs: mesh.uvs,
    uv1: mesh.uv1,
    colors: mesh.colors,
    lightBake: bakeClusterLight(mesh.positions, mesh.normals, light),
    indices: mesh.indices,
  };
};

/**
 * Emits species-specific crown leaf cluster cards for every tree and shrub lobe owned by `vol`
 * across LOD0, LOD1, and LOD2 without cube-shell fallbacks.
 */
export const emitWorldCrownClusters = (
  product: WorldProduct,
  vol: ChunkVoxelVolume,
  lod: 0 | 1 | 2,
  light?: LightBakeField,
): LeafBlockMeshBuffer | null => {
  const spanM = vol.n * vol.stepM;
  const lobes = collectChunkCrownLobes(product, vol.originX, vol.originZ, spanM);
  if (lobes.length === 0) return null;
  return emitCrownMeshFromLobes(
    product,
    lobes,
    lod,
    (x, y, z) => sampleWorldOcclusion(vol, x, y, z),
    light,
  );
};

export const foliageMotion = (swayAmplitude: number, swayFrequency: number) => ({
  windSway: true,
  swayAmplitude,
  swayFrequency,
});

/**
 * Canonical `world_leaf_block` alpha-cutout leaf cluster PBR material shared by streamed chunks
 * and standalone structures.
 */
export const buildTreeLeafBlockMaterial = (
  leafBaseTexIdx: number,
  mrTexIdx?: number,
  normalTexIdx?: number,
): GltfMaterial => ({
  name: 'world_leaf_block',
  pbrMetallicRoughness: {
    baseColorTexture: { index: leafBaseTexIdx },
    ...(mrTexIdx !== undefined ? { metallicRoughnessTexture: { index: mrTexIdx } } : {}),
    metallicFactor: 0,
    roughnessFactor: mrTexIdx !== undefined ? 1 : 0.86,
  },
  ...(mrTexIdx !== undefined ? { occlusionTexture: { index: mrTexIdx, strength: 1 } } : {}),
  ...(normalTexIdx !== undefined ? { normalTexture: { index: normalTexIdx, scale: 1 } } : {}),
  alphaMode: 'MASK',
  alphaCutoff: FOLIAGE_CUTOFF,
  doubleSided: true,
  extras: {
    ashfoxFlora: foliageMotion(0.045, 1.15),
    ashfoxSss: { power: 2.2 },
  },
});

/** Compiles quantized crown leaf-cluster geometry sharing the parent LOD node's quantization bounds. */
export const compileLeafBlocksPrimitive = (
  writer: GltfBinaryWriter,
  buf: LeafBlockMeshBuffer,
  bounds: PositionBounds,
  materialIdx: number,
  includeTangents = true,
): GltfPrimitive => {
  const tangents =
    includeTangents && buf.indices.length >= 3
      ? computeOrthogonalTangents(buf.positions, buf.normals, buf.uvs, buf.indices)
      : undefined;
  return compileGltfPrimitive(
    writer,
    normalizePositionsWithBounds(buf.positions, bounds),
    buf.normals,
    buf.uvs,
    undefined,
    materialIdx,
    buf.indices,
    buf.colors,
    tangents,
    buf.uv1,
    undefined,
    undefined,
    undefined,
    undefined,
    lightBakeStream(buf.lightBake, buf.positions.length / 3),
  );
};
