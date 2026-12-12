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

export interface BoundGltf extends CompiledGltf {
  readonly baseImages: ReadonlyMap<
    string,
    { readonly textureIndex: number; readonly imageIndex: number }
  >;
}

/** Resolve each source through its emitted base texture, including shared atlas members. */
export const bindBaseImages = (
  document: GltfDocument,
  textureById: ReadonlyMap<string, number>,
): BoundGltf['baseImages'] => {
  const bindings = new Map<string, { textureIndex: number; imageIndex: number }>();
  for (const [id, textureIndex] of textureById) {
    const imageIndex = document.textures?.[textureIndex]?.source;
    if (imageIndex === undefined) throw new TypeError(`Missing base texture for ${id}`);
    bindings.set(id, { textureIndex, imageIndex });
  }
  return bindings;
};
