import type { WorldProduct } from '../../../../compiler/world/contract';
import { WORLD_LIGHT_PRESETS } from '../../../../compiler/world/atmoLook';
import { canonicalJsonString } from '../../../../canonicalJson';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxSettingsOverride,
  type AshfoxWaterSettings,
} from '../../../../settings';
import type {
  GltfDocument,
  GltfExtensionName,
  GltfMaterial,
  GltfMesh,
  GltfNode,
} from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import {
  ATLAS_EMISSIVE_LAYERS,
  ATLAS_SLOT_COUNT,
  ATLAS_TILE_UV_RECTS,
  TERRAIN_ATLAS_SPEC,
  atlasTileIndex,
  buildTerrainPbrAtlas,
} from './worldAtlas';
import { TILE_NORMAL_DEPTH_M } from './worldAtlasPbr';
import type { WorldBoxCollider } from '../../../../compiler/world/contract';
import { buildFloraAtlasPng } from './worldFloraTex';
import { TERRAIN_TEXTURE_URIS, buildChunkMediaArrays, buildLeafAtlasPng } from './worldLeafTex';
import { buildTerrainAoLutPng } from './worldTerrainAo';
import { buildWaterMaterialSlots } from './worldWaterLook';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  worldLod0ColumnGrid,
} from './worldColumns';
import { worldLodDistances } from './worldLodRing';
import { computeWorldPlayableBounds, resolveWorldCameraSpawn } from './worldQaCam';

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
  readonly subBinPath?: string;
  readonly subSpanCount?: number;
  readonly boxColliderCount: number;
  readonly boxColliders?: readonly WorldBoxCollider[];
}

/**
 * Decode contract of every chunk `.height.bin`, written to the manifest as `heightBin`: one
 * little-endian u16 per LOD0 voxel column (`samplesPerAxis^2`, row-major, z outer), sampled at
 * column centres `origin + (i + 0.5) * spacing`, holding the rendered column top
 * `decodeMin + v / 65535 * (decodeMax - decodeMin)`.
 */
interface WorldHeightBinFormat {
  readonly layout: 'column_top_u16';
  readonly samplesPerAxis: number;
  readonly spacing: number;
  readonly decodeMin: number;
  readonly decodeMax: number;
}

const worldHeightBinFormat = (hf: WorldProduct['heightfield']): WorldHeightBinFormat => {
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
): {
  readonly bytes: Uint8Array;
  readonly min: number;
  readonly max: number;
} => {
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

const chunkSettlementNames = (product: WorldProduct, originX: number, originZ: number) => {
  const { chunkSize } = product.heightfield;
  return product.settlements
    .filter(
      (s) =>
        s.at[0] >= originX - s.radius &&
        s.at[0] <= originX + chunkSize + s.radius &&
        s.at[1] >= originZ - s.radius &&
        s.at[1] <= originZ + chunkSize + s.radius,
    )
    .map((s) => s.name);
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
  colliders: readonly WorldBoxCollider[],
  subBin?: { readonly path: string; readonly spanCount: number },
): WorldChunkMeta => {
  const hf = product.heightfield;
  const inChunk = (x: number, z: number) =>
    x >= originX && x < originX + hf.chunkSize && z >= originZ && z < originZ + hf.chunkSize;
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
    lodDistances: worldLodDistances(hf),
    drawCallsLod0,
    scatterCount,
    poiCount,
    settlements: chunkSettlementNames(product, originX, originZ),
    bridgeCount: product.bridges.filter((b) => inChunk(b.position[0], b.position[2])).length,
    caveCount: product.caves.filter((c) => inChunk(c.entrance[0], c.entrance[2])).length,
    navRes,
    zoneIds,
    landmarkCount: product.landmarks.filter((lm) => inChunk(lm.position[0], lm.position[2])).length,
    ...(subBin ? { subBinPath: subBin.path, subSpanCount: subBin.spanCount } : {}),
    boxColliderCount: colliders.length,
    ...(colliders.length > 0 ? { boxColliders: colliders } : {}),
  };
};

const manifestNetworkFields = (product: WorldProduct) => ({
  roads: product.roads.map(({ name, kind, surface, width, actualMaxSlope, points }) => ({
    name,
    kind,
    surface,
    width,
    actualMaxSlope,
    pointCount: points.length,
  })),
  rivers: product.rivers.map(({ id, width, points }) => ({
    id,
    width,
    pointCount: points.length,
  })),
  caves: product.caves.map(
    ({
      name,
      profile,
      lighting,
      connectRoads,
      waterLevel,
      entrance,
      exit,
      radius,
      portals,
      chambers,
      openings,
      walkableCells,
    }) => ({
      name,
      profile,
      lighting,
      connectRoads,
      ...(waterLevel !== undefined ? { waterLevel } : {}),
      entrance,
      ...(exit ? { exit } : {}),
      radius,
      portals,
      chambers,
      openings,
      walkableCells,
    }),
  ),
});

/** Serializes the deterministic `schemaVersion: 2` `.world.json` world manifest. */
export const buildWorldManifestJson = (
  product: WorldProduct,
  chunkMetas: readonly WorldChunkMeta[],
  hasCanopy: boolean,
  textureFiles: readonly string[],
): string => {
  const hf = product.heightfield;
  const atmo = product.source.atmosphere;
  const playableBounds = computeWorldPlayableBounds(product, chunkMetas);
  const cameraSpawn = resolveWorldCameraSpawn(product);
  return canonicalJsonString({
    schemaVersion: 2,
    id: product.id,
    streaming: product.source.terrain.streaming,
    edge: product.source.terrain.edge,
    playableBounds,
    cameraSpawn,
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
    ...manifestNetworkFields(product),
    waterfalls: product.waterfalls,
    lakes: product.lakes,
    crossings: product.crossings,
    bridges: product.bridges,
    pois: product.pois,
    landmarks: product.landmarks,
    zones: product.zones,
    navGraph: product.navGraph,
    horizonFile: 'world_horizon.glb',
    heightBin: worldHeightBinFormat(hf),
    textureFiles,
    ...(hasCanopy ? { canopyFile: 'world_canopy.glb' } : {}),
    chunks: chunkMetas,
  });
};

export interface WorldTextureArtifact {
  readonly path: string;
  readonly bytes: Uint8Array;
}

/** The shared terrain, flora, and 16x16 leaf block atlas images at their bundle paths. */
export const buildWorldTerrainTextures = (
  settings?: AshfoxSettingsOverride,
): readonly WorldTextureArtifact[] => {
  const atlas = buildTerrainPbrAtlas(settings);
  const bytes = [
    atlas.baseColorPng,
    atlas.metallicRoughnessPng,
    atlas.normalPng,
    buildTerrainAoLutPng(),
    buildFloraAtlasPng(),
    buildLeafAtlasPng(),
  ];
  return TERRAIN_TEXTURE_URIS.map(([, uri], i) => ({
    path: `chunks/${uri}`,
    bytes: bytes[i]!,
  }));
};

export interface ChunkAtlasTextureIndices {
  readonly baseColor: number;
  readonly metallicRoughness: number;
  readonly normal: number;
}

export const CHUNK_ATLAS_TEXTURE_INDICES: ChunkAtlasTextureIndices = {
  baseColor: 0,
  metallicRoughness: 1,
  normal: 2,
};

/** Returns per-chunk GLB texture indices depending on whether scatter normal map is included. */
export const chunkTextureSlotLayout = (includeNormal: boolean) => ({
  aoLut: includeNormal ? 3 : 2,
  flora: includeNormal ? 4 : 3,
  leaf: includeNormal ? 5 : 4,
  mediaCount: includeNormal ? 6 : 5,
});

export const TERRAIN_UV_UNIT_SCALE = 256;
const TERRAIN_UV_TRANSFORM_SCALE = 1 / TERRAIN_UV_UNIT_SCALE;

// A plain glTF viewer samples one neutral texel. The SDK arrays use the original UV
// attribute, without the glTF base map transform.
const fallbackRect = atlasTileIndex('alpine_rock') * 4;
const TERRAIN_FALLBACK_TRANSFORM: NonNullable<
  GltfMaterial['pbrMetallicRoughness']['baseColorTexture']
>['extensions'] = {
  KHR_texture_transform: {
    scale: [0, 0],
    offset: [
      (ATLAS_TILE_UV_RECTS[fallbackRect]! + ATLAS_TILE_UV_RECTS[fallbackRect + 2]!) / 2,
      (ATLAS_TILE_UV_RECTS[fallbackRect + 1]! + ATLAS_TILE_UV_RECTS[fallbackRect + 3]!) / 2,
    ],
  },
};

/** Terrain PBR material descriptor (`Texture2DArray` metadata + canonical `1/256m` UV transform). */
export const buildTerrainPbrMaterial = (
  aoStrength: number,
  bindOcclusion = true,
  name = 'world_voxel_terrain_pbr',
  aoLutTexIndex = 3,
): GltfMaterial => ({
  name,
  pbrMetallicRoughness: {
    baseColorTexture: {
      index: CHUNK_ATLAS_TEXTURE_INDICES.baseColor,
      extensions: TERRAIN_FALLBACK_TRANSFORM,
    },
    metallicRoughnessTexture: {
      index: CHUNK_ATLAS_TEXTURE_INDICES.metallicRoughness,
      extensions: TERRAIN_FALLBACK_TRANSFORM,
    },
    metallicFactor: 1,
    roughnessFactor: 1,
  },
  ...(bindOcclusion
    ? {
        occlusionTexture: {
          index: aoLutTexIndex,
          texCoord: 1,
          strength: aoStrength,
        },
      }
    : {}),
  extras: {
    ashfoxTerrainArray: {
      cols: TERRAIN_ATLAS_SPEC.cols,
      rows: TERRAIN_ATLAS_SPEC.rows,
      tilePx: TERRAIN_ATLAS_SPEC.tilePx,
      layerCount: ATLAS_SLOT_COUNT,
      uvScale: TERRAIN_UV_TRANSFORM_SCALE,
      hasOrmhHeight: true,
      pomDepthM: TILE_NORMAL_DEPTH_M,
      macroScaleM: [24, 96],
      normalUri: 'textures/terrain_normal.png',
      emissiveLayers: ATLAS_EMISSIVE_LAYERS,
    },
  },
});

/**
 * Terrain and water PBR materials of a chunk GLB. All terrain LODs share the 2D TextureArray
 * material (1 opaque terrain draw call per chunk; zero chunk macro PNGs).
 */
export const buildChunkMaterials = (
  writer: GltfBinaryWriter,
  hasWater: boolean,
  waterSettings: AshfoxWaterSettings = DEFAULT_ASHFOX_SETTINGS.water,
  aoStrength: number = DEFAULT_ASHFOX_SETTINGS.world.aoStrength,
  hasCascades = false,
  includeNormal = true,
) => {
  const slots = chunkTextureSlotLayout(includeNormal);
  const materials: GltfMaterial[] = [
    buildTerrainPbrMaterial(aoStrength, true, undefined, slots.aoLut),
  ];
  // Water owns image/texture directly after shared terrain/flora/leaf maps, and sampler index 4.
  const waterIdx = slots.mediaCount;
  const waterSamplerIdx = 4;
  const water = hasWater
    ? buildWaterMaterialSlots(
        writer,
        waterIdx,
        waterSamplerIdx,
        waterIdx,
        waterSettings,
        hasCascades,
      )
    : null;
  const waterMatIdx = water ? materials.push(water.material) - 1 : -1;
  const cascadeMatIdx =
    water?.cascadeMaterial !== undefined ? materials.push(water.cascadeMaterial) - 1 : -1;
  return { materials, waterMatIdx, cascadeMatIdx, water };
};

/** Window response is independently scheduled by the Three world lighting controller. */
export const buildWorldWindowMaterial = (near: boolean, night: number): GltfMaterial => {
  const strength = near ? 0.17 : 0.85;
  const emissive = [1, 0.37, 0.09] as const;
  return {
    name: near ? 'world_window_glass' : 'world_window_distant',
    pbrMetallicRoughness: {
      baseColorFactor: near ? [0.59, 0.76, 0.79, 0.29] : [0.033, 0.043, 0.052, 1],
      metallicFactor: near ? 0.03 : 0.32,
      roughnessFactor: near ? 0.22 : 0.31,
    },
    ...(near ? { alphaMode: 'BLEND', doubleSided: true } : {}),
    emissiveFactor: [
      emissive[0] * strength * night,
      emissive[1] * strength * night,
      emissive[2] * strength * night,
    ],
    extras: { ashfoxWindowGlow: emissive.map((channel) => channel * strength) },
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
  opts: {
    readonly usesInstancing: boolean;
    readonly usesTextureTransform?: boolean;
    readonly includeNormal?: boolean;
  },
): GltfDocument => {
  const { water } = slots;
  const used: GltfExtensionName[] = ['KHR_mesh_quantization'];
  if (opts.usesInstancing) used.push('EXT_mesh_gpu_instancing');
  if (opts.usesTextureTransform) used.push('KHR_texture_transform');
  const { images, samplers, textures } = buildChunkMediaArrays(water, opts.includeNormal ?? true);
  return {
    asset: { version: '2.0', generator: 'ashfox engine core' },
    extensionsUsed: used,
    extensionsRequired: opts.usesTextureTransform
      ? ['KHR_mesh_quantization', 'KHR_texture_transform']
      : ['KHR_mesh_quantization'],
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
