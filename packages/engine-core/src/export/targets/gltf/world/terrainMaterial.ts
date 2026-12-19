import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  SURFACE_TUNING,
  TERRAIN_ATLAS_CHANNEL_LAYOUT,
  TERRAIN_ATLAS_VERSION,
} from '../../../../../../../packages/library/sdk/spec/surface';
import { DEFAULT_ASHFOX_SETTINGS, type TerrainTilePx } from '../../../../settings';
import { sourceTable } from './surfaceRegistry';
import type { GltfMaterial } from '../contract';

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

export const TERRAIN_UV_UNIT_SCALE = 256;
const TERRAIN_UV_TRANSFORM_SCALE = 1 / TERRAIN_UV_UNIT_SCALE;

// A plain glTF viewer samples one neutral texel. The SDK arrays use the original UV
// attribute, without the glTF base map transform.
const viewerTransform = ({
  cols,
  rows,
}: ReturnType<typeof sourceTable>['draftSpec']): NonNullable<
  GltfMaterial['pbrMetallicRoughness']['baseColorTexture']
>['extensions'] => ({
  KHR_texture_transform: {
    scale: [0, 0],
    offset: [0.5 / cols, 0.5 / rows],
  },
});

/** Terrain PBR material descriptor (`Texture2DArray` metadata + canonical `1/256m` UV transform). */
export const buildTerrainPbrMaterial = (
  world: Pick<WorldProduct, 'id' | 'surfaces'>,
  aoStrength: number,
  bindOcclusion = true,
  name = 'world_voxel_terrain_pbr',
  aoLutTexIndex = 3,
  tilePx: TerrainTilePx = DEFAULT_ASHFOX_SETTINGS.world.terrainTilePx,
): GltfMaterial => ({
  name,
  pbrMetallicRoughness: {
    baseColorTexture: {
      index: CHUNK_ATLAS_TEXTURE_INDICES.baseColor,
      extensions: viewerTransform(sourceTable(world).draftSpec),
    },
    metallicRoughnessTexture: {
      index: CHUNK_ATLAS_TEXTURE_INDICES.metallicRoughness,
      extensions: viewerTransform(sourceTable(world).draftSpec),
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
      cols: sourceTable(world).draftSpec.cols,
      rows: sourceTable(world).draftSpec.rows,
      tilePx,
      layerCount: sourceTable(world).layers.length,
      uvScale: TERRAIN_UV_TRANSFORM_SCALE,
      hasOrmhHeight: true,
      atlasVersion: TERRAIN_ATLAS_VERSION,
      channelLayout: TERRAIN_ATLAS_CHANNEL_LAYOUT,
      hasBasinPotential: true,
      pomDepthM: sourceTable(world).pomDepthM,
      layers: sourceTable(world).layers,
      macroScaleM: [SURFACE_TUNING.macroNearM, SURFACE_TUNING.macroFarM],
      normalUri: 'textures/terrain_normal.png',
      emissiveLayers: sourceTable(world).emissiveLayers,
    },
  },
});
