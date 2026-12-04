import type { WorldProduct } from '../../../../compiler/world/contract';
import { WORLD_LIGHT_PRESETS } from '../../../../compiler/world/atmoLook';
import { canonicalJsonString } from '../../../../canonicalJson';
import { resolvePackedAtlasFilter } from '../../../../model/textureFilter';
import type {
  GltfDocument,
  GltfExtensionName,
  GltfImage,
  GltfMaterial,
  GltfMesh,
  GltfNode,
  GltfSampler,
  GltfTexture,
} from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { buildTerrainPbrAtlas } from './worldAtlas';
import { buildWaterMaterialSlots } from './worldWaterLook';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  worldLod0ColumnGrid,
} from './worldColumns';

export const WORLD_LOD_DISTANCES: readonly [number, number, number] = [0, 96, 240];

export interface WorldChunkMeta {
  readonly cx: number;
  readonly cz: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly heightMin: number;
  readonly heightMax: number;
  readonly worldHeightMin: number;
  readonly worldHeightMax: number;
  readonly lodDistances: readonly [number, number, number];
  readonly drawCallsLod0: number;
  readonly scatterCount: number;
  readonly poiCount: number;
  readonly settlements: readonly string[];
  readonly bridgeCount: number;
  readonly caveCount: number;
  readonly navRes: number;
  readonly zoneIds: readonly string[];
  readonly landmarkCount: number;
}

/**
 * Decode contract of every chunk `.height.bin`, written to the manifest as `heightBin`: one
 * little-endian u16 per LOD0 voxel column (`samplesPerAxis^2`, row-major, z outer), sampled at
 * column centres `origin + (i + 0.5) * spacing`, holding the rendered column top
 * `decodeMin + v / 65535 * (decodeMax - decodeMin)`.
 */
export interface WorldHeightBinFormat {
  readonly layout: 'column_top_u16';
  readonly samplesPerAxis: number;
  readonly spacing: number;
  readonly decodeMin: number;
  readonly decodeMax: number;
}

export const worldHeightBinFormat = (hf: WorldProduct['heightfield']): WorldHeightBinFormat => {
  const { n, step } = worldLod0ColumnGrid(hf);
  const decodeMin = Math.floor(hf.heightMin);
  return {
    layout: 'column_top_u16',
    samplesPerAxis: n,
    spacing: step,
    decodeMin,
    decodeMax: Math.max(decodeMin + 1, Math.ceil(hf.heightMax)),
  };
};

/** Encodes one chunk's rendered LOD0 column tops (the mesher's own heights) as a `.height.bin`. */
export const encodeChunkHeightBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly bytes: Uint8Array; readonly min: number; readonly max: number } => {
  const hf = product.heightfield;
  const fmt = worldHeightBinFormat(hf);
  const n = fmt.samplesPerAxis;
  const scratch = ensureChunkColumnScratch(null, n * n);
  fillChunkColumnScratch(product, originX, originZ, fmt.spacing, n, scratch);
  const span = fmt.decodeMax - fmt.decodeMin;
  const bytes = new Uint8Array(n * n * 2);
  const view = new DataView(bytes.buffer);
  let min = Infinity;
  let max = -Infinity;
  for (let i = 0; i < n * n; i += 1) {
    const h = scratch.heights[i]!;
    min = Math.min(min, h);
    max = Math.max(max, h);
    const u = Math.round(Math.max(0, Math.min(1, (h - fmt.decodeMin) / span)) * 65535);
    view.setUint16(i * 2, u, true);
  }
  return { bytes, min, max };
};

/** Collects deterministic metadata for one terrain chunk artifact. */
export const collectChunkMeta = (
  product: WorldProduct,
  cx: number,
  cz: number,
  originX: number,
  originZ: number,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
  hBin: { readonly min: number; readonly max: number },
  drawCallsLod0: number,
  scatterCount: number,
  poiCount: number,
  navRes: number,
): WorldChunkMeta => {
  const hf = product.heightfield;
  const inChunk = (x: number, z: number) =>
    x >= originX && x < originX + hf.chunkSize && z >= originZ && z < originZ + hf.chunkSize;
  const settlements = product.settlements
    .filter(
      (s) =>
        s.at[0] >= originX - s.radius &&
        s.at[0] <= originX + hf.chunkSize + s.radius &&
        s.at[1] >= originZ - s.radius &&
        s.at[1] <= originZ + hf.chunkSize + s.radius,
    )
    .map((s) => s.name);
  const zoneIds = product.zones
    .filter(
      (z) =>
        z.bounds.maxX >= originX &&
        z.bounds.minX <= originX + hf.chunkSize &&
        z.bounds.maxZ >= originZ &&
        z.bounds.minZ <= originZ + hf.chunkSize,
    )
    .map((z) => z.name);
  return {
    cx,
    cz,
    boundsMin,
    boundsMax,
    heightMin: hBin.min,
    heightMax: hBin.max,
    worldHeightMin: hf.heightMin,
    worldHeightMax: hf.heightMax,
    lodDistances: WORLD_LOD_DISTANCES,
    drawCallsLod0,
    scatterCount,
    poiCount,
    settlements,
    bridgeCount: product.bridges.filter((b) => inChunk(b.position[0], b.position[2])).length,
    caveCount: product.caves.filter((c) => inChunk(c.entrance[0], c.entrance[2])).length,
    navRes,
    zoneIds,
    landmarkCount: product.landmarks.filter((lm) => inChunk(lm.position[0], lm.position[2])).length,
  };
};

/** Serializes the deterministic `schemaVersion: 2` `.world.json` world manifest. */
export const buildWorldManifestJson = (
  product: WorldProduct,
  chunkMetas: readonly unknown[],
  hasCanopy: boolean,
): string => {
  const hf = product.heightfield;
  const atmo = product.source.atmosphere;
  return canonicalJsonString({
    schemaVersion: 2,
    id: product.id,
    streaming: product.source.terrain.streaming,
    size: hf.size,
    chunkSize: hf.chunkSize,
    chunksPerAxis: hf.chunksPerAxis,
    seaLevel: hf.seaLevel,
    oceanFloor: hf.oceanFloor,
    heightMin: hf.heightMin,
    heightMax: hf.heightMax,
    atmosphere: {
      ...atmo,
      alpenglow: WORLD_LIGHT_PRESETS[atmo.preset].alpenglow,
      mieHalo: WORLD_LIGHT_PRESETS[atmo.preset].mieHalo,
    },
    worldState: product.worldState,
    regions: product.source.regions,
    settlements: product.settlements,
    roads: product.roads.map((r) => ({
      name: r.name,
      kind: r.kind,
      surface: r.surface,
      width: r.width,
      actualMaxSlope: r.actualMaxSlope,
      pointCount: r.points.length,
    })),
    rivers: product.rivers.map((r) => ({ id: r.id, width: r.width, pointCount: r.points.length })),
    waterfalls: product.waterfalls,
    lakes: product.lakes,
    crossings: product.crossings,
    bridges: product.bridges,
    caves: product.caves.map((c) => ({
      name: c.name,
      kind: c.kind,
      entrance: c.entrance,
      radius: c.radius,
      walkableCells: c.walkableCells,
    })),
    pois: product.pois,
    landmarks: product.landmarks,
    zones: product.zones,
    navGraph: product.navGraph,
    horizonFile: 'world_horizon.glb',
    heightBin: worldHeightBinFormat(hf),
    ...(hasCanopy ? { canopyFile: 'world_canopy.glb' } : {}),
    chunks: chunkMetas,
  });
};

/** Encodes terrain and water PBR material slots into a chunk glTF binary writer. */
export const buildChunkMaterials = (writer: GltfBinaryWriter, hasWater: boolean) => {
  const atlas = buildTerrainPbrAtlas();
  const baseBv = writer.addBufferView(atlas.baseColorPng);
  const mrBv = writer.addBufferView(atlas.metallicRoughnessPng);
  const normBv = writer.addBufferView(atlas.normalPng);
  const materials: GltfMaterial[] = [
    {
      name: 'world_voxel_terrain_pbr',
      pbrMetallicRoughness: {
        baseColorTexture: { index: 0 },
        metallicRoughnessTexture: { index: 1 },
        metallicFactor: 1,
        roughnessFactor: 1,
      },
      normalTexture: { index: 2, scale: 0.75 },
    },
  ];
  // Water owns texture/image 3 and sampler 1 after the three nearest-filtered terrain maps.
  const water = hasWater ? buildWaterMaterialSlots(writer, 3, 1, 3) : null;
  const waterMatIdx = water ? materials.push(water.material) - 1 : -1;
  return {
    imgBvs: [baseBv, mrBv, normBv] as const,
    materials,
    waterMatIdx,
    water,
  };
};

/** Assembles a complete `GltfDocument` header for a terrain chunk GLB. */
export const buildChunkGltfDoc = (
  cx: number,
  cz: number,
  writer: GltfBinaryWriter,
  nodes: GltfNode[],
  meshes: GltfMesh[],
  slots: ReturnType<typeof buildChunkMaterials>,
  materials: GltfMaterial[],
  usesInstancing: boolean,
): GltfDocument => {
  const { imgBvs, water } = slots;
  const used: GltfExtensionName[] = usesInstancing
    ? ['MSFT_lod', 'EXT_mesh_gpu_instancing']
    : ['MSFT_lod'];
  if (water) used.push('KHR_materials_ior');
  const images: GltfImage[] = [
    { bufferView: imgBvs[0], mimeType: 'image/png', name: 'terrain_base' },
    { bufferView: imgBvs[1], mimeType: 'image/png', name: 'terrain_mr' },
    { bufferView: imgBvs[2], mimeType: 'image/png', name: 'terrain_normal' },
  ];
  const textures: GltfTexture[] = [
    { sampler: 0, source: 0, name: 'terrain_base' },
    { sampler: 0, source: 1, name: 'terrain_mr' },
    { sampler: 0, source: 2, name: 'terrain_normal' },
  ];
  const samplers: GltfSampler[] = [
    { ...resolvePackedAtlasFilter('nearest'), wrapS: 10497, wrapT: 10497 },
  ];
  if (water) {
    images.push(water.image);
    textures.push(water.texture);
    samplers.push(water.sampler);
  }
  return {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    extensionsUsed: used,
    scene: 0,
    scenes: [{ name: `c_${cx}_${cz}`, nodes: [0] }],
    nodes,
    buffers: [{ byteLength: writer.byteLength }],
    bufferViews: writer.state.bufferViews,
    accessors: writer.state.accessors,
    meshes,
    images,
    samplers,
    textures,
    materials,
  };
};
