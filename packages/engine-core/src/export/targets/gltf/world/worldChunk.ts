import type { WorldProduct } from '../../../../compiler/world/contract';
import { sampleGridBilinear } from '../../../../compiler/world/noise';
import { stringifyCompactDeterministicJson } from '../../../json';
import type {
  GltfDocument,
  GltfExtensionName,
  GltfImage,
  GltfMaterial,
  GltfMesh,
  GltfNode,
  GltfTexture,
} from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { buildTerrainPbrAtlas } from './worldAtlas';
import { buildRoadPbrTextures } from './worldSurfaceTable';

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

/** Encodes a normalized 16-bit little-endian height bin for one world chunk. */
export const encodeChunkHeightBin = (
  product: WorldProduct,
  originX: number,
  originZ: number,
): { readonly bytes: Uint8Array; readonly min: number; readonly max: number } => {
  const hf = product.heightfield;
  const samples = hf.chunkQuads + 1;
  const arr = new Uint16Array(samples * samples);
  const span = Math.max(1e-3, hf.heightMax - hf.heightMin);
  let min = Infinity;
  let max = -Infinity;
  for (let z = 0; z < samples; z += 1) {
    const wz = originZ + (z / hf.chunkQuads) * hf.chunkSize;
    for (let x = 0; x < samples; x += 1) {
      const wx = originX + (x / hf.chunkQuads) * hf.chunkSize;
      const h = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz);
      min = Math.min(min, h);
      max = Math.max(max, h);
      arr[z * samples + x] = Math.round(
        Math.max(0, Math.min(1, (h - hf.heightMin) / span)) * 65535,
      );
    }
  }
  const bytes = new Uint8Array(arr.byteLength);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < arr.length; i += 1) view.setUint16(i * 2, arr[i]!, true);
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
  return stringifyCompactDeterministicJson({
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
      alpenglow: atmo.preset === 'golden_hour' || atmo.preset === 'twilight' ? 0.85 : 0.25,
      mieHalo: atmo.preset === 'golden_hour' ? 0.72 : atmo.preset === 'twilight' ? 0.6 : 0.3,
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
    ...(hasCanopy ? { canopyFile: 'world_canopy.glb' } : {}),
    chunks: chunkMetas,
  });
};

/** Encodes terrain, water, and road PBR material slots into a chunk glTF binary writer. */
const appendRoadMaterial = (
  writer: GltfBinaryWriter,
  materials: GltfMaterial[],
): { readonly roadImgBvs: readonly [number, number, number]; readonly roadMatIdx: number } => {
  const roadTex = buildRoadPbrTextures();
  const roadImgBvs: readonly [number, number, number] = [
    writer.addBufferView(roadTex.baseColorPng),
    writer.addBufferView(roadTex.metallicRoughnessPng),
    writer.addBufferView(roadTex.normalPng),
  ];
  const roadMatIdx =
    materials.push({
      name: 'world_road_pbr',
      pbrMetallicRoughness: {
        baseColorTexture: { index: 3 },
        metallicRoughnessTexture: { index: 4 },
        metallicFactor: 1,
        roughnessFactor: 1,
      },
      normalTexture: { index: 5, scale: 0.65 },
    }) - 1;
  return { roadImgBvs, roadMatIdx };
};

export const buildChunkMaterials = (
  writer: GltfBinaryWriter,
  hasWater: boolean,
  hasRoad: boolean,
) => {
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
  const waterMatIdx = hasWater
    ? materials.push({
        name: 'world_water',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 0.82],
          metallicFactor: 0.04,
          roughnessFactor: 0.12,
        },
        alphaMode: 'BLEND',
        doubleSided: true,
      }) - 1
    : -1;
  const roadRes = hasRoad ? appendRoadMaterial(writer, materials) : null;
  return {
    imgBvs: [baseBv, mrBv, normBv] as const,
    roadImgBvs: roadRes?.roadImgBvs ?? null,
    materials,
    waterMatIdx,
    roadMatIdx: roadRes?.roadMatIdx ?? -1,
  };
};

/** Assembles a complete `GltfDocument` header for a terrain chunk GLB. */
export const buildChunkGltfDoc = (
  cx: number,
  cz: number,
  writer: GltfBinaryWriter,
  nodes: GltfNode[],
  meshes: GltfMesh[],
  imgBvs: readonly [number, number, number],
  roadImgBvs: readonly [number, number, number] | null,
  materials: GltfMaterial[],
  usesInstancing: boolean,
): GltfDocument => {
  const used: GltfExtensionName[] = usesInstancing
    ? ['MSFT_lod', 'EXT_mesh_gpu_instancing']
    : ['MSFT_lod'];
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
  if (roadImgBvs) {
    images.push(
      { bufferView: roadImgBvs[0], mimeType: 'image/png', name: 'road_base' },
      { bufferView: roadImgBvs[1], mimeType: 'image/png', name: 'road_mr' },
      { bufferView: roadImgBvs[2], mimeType: 'image/png', name: 'road_normal' },
    );
    textures.push(
      { sampler: 0, source: 3, name: 'road_base' },
      { sampler: 0, source: 4, name: 'road_mr' },
      { sampler: 0, source: 5, name: 'road_normal' },
    );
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
    samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 10497, wrapT: 10497 }],
    textures,
    materials,
  };
};
