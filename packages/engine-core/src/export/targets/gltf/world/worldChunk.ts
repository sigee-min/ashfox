import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { atmosphereFromLook } from '../../../../../../../packages/library/sdk/spec/lookAtmosphere';
import { sourceTable } from './surfaceRegistry';
import type { FloraCellId } from '../../../../project/directory/worldFlora';
import { canonicalJsonString } from '../../../../canonicalJson';
import { resolveProductWater } from '../../../../compiler/world/waterLook';
import {
  DEFAULT_ASHFOX_SETTINGS,
  type AshfoxSettingsOverride,
  type TerrainTilePx,
} from '../../../../settings';
import type { GltfMaterial } from '../contract';
import type { GltfBinaryWriter } from '../mesh/binary';
import { compileWorkspaceSprite } from '../../../../compiler/directory/sprite';
import { packSurfaceAtlas, type TerrainPbrAtlas, type WorldAtlasPng } from './worldAtlasCustom';
import type { WorldBoxCollider } from '../../../../compiler/world/contract';
import { createFloraPbrAtlasBuilder } from './floraAtlas';
import { TERRAIN_TEXTURE_URIS } from './worldLeafTex';
import { buildTerrainAoLutPng } from './worldTerrainAo';
import {
  appendWaterMaterialIndices,
  buildWaterMaterialSlots,
  type WaterBodyMaterialPlan,
} from './worldWaterLook';
import {
  ensureChunkColumnScratch,
  fillChunkColumnScratch,
  worldLod0ColumnGrid,
} from './worldColumns';
import { worldLodDistances, worldLodErrors } from './worldLodRing';
import {
  WORLD_HEIGHT_BIN_LAYOUT,
  WORLD_MANIFEST_SCHEMA_VERSION,
  type WorldHeightBinFormat,
} from '../../../../../../../packages/library/sdk/spec/worldManifest';
import {
  VOXEL_GI_BRICK_CORE,
  VOXEL_GI_BRICK_HALO,
  VOXEL_GI_SCHEMA_VERSION,
  type VoxelGiChunkMeta,
} from '../../../../../../../packages/library/sdk/spec/voxelGi';
import { computeWorldPlayableBounds, resolveWorldCameraSpawn } from './worldQaCam';
import { buildTerrainPbrMaterial } from './terrainMaterial';
import { chunkGiCellScaleM } from './worldChunkVolume';

export interface WorldChunkMeta {
  readonly cx: number;
  readonly cz: number;
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly heightMin: number;
  readonly heightMax: number;
  readonly worldHeightMin: number;
  readonly worldHeightMax: number;
  readonly lodErrors: readonly [number, number, number];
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
  readonly giBinPath?: string;
  readonly giBrickCount?: number;
  readonly rayBinPath?: string;
  readonly rayBrickCount?: number;
  readonly boxColliderCount: number;
  readonly boxColliders?: readonly WorldBoxCollider[];
  readonly voxelGi?: VoxelGiChunkMeta;
}

const worldHeightBinFormat = (hf: WorldProduct['heightfield']): WorldHeightBinFormat => {
  const { n, step } = worldLod0ColumnGrid(hf);
  const decodeMin = Math.floor(hf.heightMin);
  return {
    layout: WORLD_HEIGHT_BIN_LAYOUT,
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
  giBin?: { readonly path: string; readonly brickCount: number },
  rayBin?: { readonly path: string; readonly brickCount: number },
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
    lodErrors: worldLodErrors(hf),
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
    ...(giBin ? { giBinPath: giBin.path, giBrickCount: giBin.brickCount } : {}),
    ...(rayBin ? { rayBinPath: rayBin.path, rayBrickCount: rayBin.brickCount } : {}),
    boxColliderCount: colliders.length,
    ...(colliders.length > 0 ? { boxColliders: colliders } : {}),
    voxelGi: {
      schemaVersion: VOXEL_GI_SCHEMA_VERSION,
      cx,
      cz,
      cellScaleM: chunkGiCellScaleM(hf.chunkSize),
      boundsMin,
      boundsMax,
      valid: Number.isFinite(boundsMin[0]) && Number.isFinite(boundsMax[0]),
      brickCore: VOXEL_GI_BRICK_CORE,
      brickHalo: VOXEL_GI_BRICK_HALO,
      staticBounceExcluded: true,
    },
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

/** Serializes the deterministic `.world.json` world manifest (wire schema in `worldManifest.ts`). */
export const buildWorldManifestJson = (
  product: WorldProduct,
  chunkMetas: readonly WorldChunkMeta[],
  hasCanopy: boolean,
  textureFiles: readonly string[],
  settings?: AshfoxSettingsOverride,
): string => {
  const hf = product.heightfield;
  const playableBounds = computeWorldPlayableBounds(product, chunkMetas);
  const cameraSpawn = resolveWorldCameraSpawn(product);
  const resolvedProduct = resolveProductWater(product, settings);
  const waterFlowSpeed = settings?.water?.flowSpeed ?? DEFAULT_ASHFOX_SETTINGS.water.flowSpeed;
  return canonicalJsonString({
    schemaVersion: WORLD_MANIFEST_SCHEMA_VERSION,
    id: product.id,
    streaming: product.source.terrain.streaming,
    edge: product.source.terrain.edge,
    playableBounds,
    cameraSpawn: { ...cameraSpawn, camera: product.cameraViews.camera },
    previews: product.cameraViews.previews,
    size: hf.size,
    chunkSize: hf.chunkSize,
    chunksPerAxis: hf.chunksPerAxis,
    seaLevel: hf.seaLevel,
    oceanFloor: hf.oceanFloor,
    heightMin: hf.heightMin,
    heightMax: hf.heightMax,
    atmosphere: atmosphereFromLook(product.look),
    worldState: product.worldState,
    ambience: product.ambience,
    regions: product.source.regions,
    settlements: product.settlements,
    ...manifestNetworkFields(product),
    waterfalls: product.waterfalls,
    lakes: product.lakes,
    water: resolvedProduct.water,
    waterFlowSpeed,
    crossings: product.crossings,
    bridges: product.bridges.map(({ profile, ...bridge }) => ({ ...bridge, style: profile.kit })),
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

export interface WorldTextureArtifact extends WorldAtlasPng {
  readonly path: string;
}

const buildFloraPbrAtlases = createFloraPbrAtlasBuilder(compileWorkspaceSprite);

/** The shared terrain, flora PBR (albedo/normal/ORM), and AO LUT images at their bundle paths. */
export const buildWorldTerrainTextures = (
  registry: Pick<import('./surfaceRegistry').SurfaceRegistry, 'records'>,
  settings?: AshfoxSettingsOverride,
  floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>,
  cells?: readonly string[],
): readonly WorldTextureArtifact[] => {
  const atlas: TerrainPbrAtlas = packSurfaceAtlas(registry.records, settings);
  const flora = buildFloraPbrAtlases(floraSprites, cells);
  const pngs = [
    atlas.baseColorPng,
    atlas.metallicRoughnessPng,
    atlas.normalPng,
    buildTerrainAoLutPng(),
    flora.base,
    flora.normal,
    flora.orm,
  ];
  return TERRAIN_TEXTURE_URIS.map(([, uri], i) => ({
    path: `chunks/${uri}`,
    ...pngs[i]!,
  }));
};

/** Returns per-chunk GLB texture indices derived from a single layout, with or without terrain normals. */
export const chunkTextureSlotLayout = (includeNormal: boolean) => {
  const aoLut = includeNormal ? 3 : 2;
  const flora = aoLut + 1;
  const floraNormal = flora + 1;
  const floraOrm = floraNormal + 1;
  const leaf = floraOrm + 1;
  return {
    aoLut,
    flora,
    floraNormal,
    floraOrm,
    leaf,
    mediaCount: leaf + 1,
  };
};

/**
 * Terrain and water PBR materials of a chunk GLB. All terrain LODs share the 2D TextureArray
 * material (1 opaque terrain draw call per chunk; zero chunk macro PNGs).
 */
export const buildChunkMaterials = (
  world: WorldProduct,
  writer: GltfBinaryWriter,
  waterBodies: readonly WaterBodyMaterialPlan[],
  waterOverride: AshfoxSettingsOverride['water'] | undefined,
  aoStrength: number = DEFAULT_ASHFOX_SETTINGS.world.aoStrength,
  includeNormal = true,
  terrainTilePx: TerrainTilePx = DEFAULT_ASHFOX_SETTINGS.world.terrainTilePx,
): {
  materials: GltfMaterial[];
  surface: ReturnType<typeof sourceTable>;
  terrainTilePx: TerrainTilePx;
  waterBodyMats: ReturnType<typeof appendWaterMaterialIndices>;
  water: ReturnType<typeof buildWaterMaterialSlots> | null;
} => {
  const slots = chunkTextureSlotLayout(includeNormal);
  const materials: GltfMaterial[] = [
    buildTerrainPbrMaterial(world, aoStrength, true, undefined, slots.aoLut, terrainTilePx),
  ];
  // Water owns image/texture directly after shared terrain/flora maps, and sampler index 4.
  const waterIdx = slots.mediaCount;
  const waterSamplerIdx = 4;
  const water =
    waterBodies.length > 0
      ? buildWaterMaterialSlots(
          writer,
          waterIdx,
          waterSamplerIdx,
          waterIdx - 1,
          waterOverride?.flowSpeed ?? DEFAULT_ASHFOX_SETTINGS.water.flowSpeed,
          waterOverride?.clarity !== undefined,
          world.water,
          waterBodies,
        )
      : null;
  const waterBodyMats = appendWaterMaterialIndices(materials, water);
  return { materials, waterBodyMats, water, terrainTilePx, surface: sourceTable(world) };
};

export { buildWorldWindowMaterial, type WorldWindowTone } from './worldWindowLod';
