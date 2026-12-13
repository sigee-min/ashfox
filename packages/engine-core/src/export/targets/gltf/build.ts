import type { TextureMapRole } from '../../../model/texture';
import type { AssetId } from '../../../model';
import type { ResolvedBlob } from '../../contract';
import type { GltfDocument } from './contract';
import type { MegaAtlasRect } from './material/atlasPack';

export interface GltfBuildOptions {
  readonly preservePartNodes?: boolean;
  readonly deferVertexCache?: boolean;
  resolvedTextures?: ReadonlyMap<AssetId, ResolvedBlob>;
}

interface GltfAtlasMeta {
  readonly materialByTextureId: ReadonlyMap<string, number>;
  readonly singleSidedMaterialByTextureId: ReadonlyMap<string, number>;
  readonly uvRectByTextureId: ReadonlyMap<string, MegaAtlasRect>;
}

export interface CompiledGltf {
  document: GltfDocument;
  binary: Uint8Array;
  atlasMeta?: GltfAtlasMeta;
}

interface ImageReference {
  readonly textureIndex: number;
  readonly imageIndex: number;
}

export type MaterialImages = {
  readonly [Role in TextureMapRole]: Role extends 'baseColor'
    ? ImageReference
    : ImageReference | null;
};

export interface MaterialImageBinding extends MaterialImages {
  readonly materialIndices: readonly number[];
}

export interface BoundGltf extends CompiledGltf {
  readonly materialByTextureId: ReadonlyMap<string, number>;
  readonly imageBindings: ReadonlyMap<string, MaterialImageBinding>;
}
