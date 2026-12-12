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
  readonly materialByTextureId: ReadonlyMap<string, number>;
  readonly baseImages: ReadonlyMap<
    string,
    { readonly textureIndex: number; readonly imageIndex: number }
  >;
}

/** Resolve each source through its emitted base texture, including shared atlas members. */
export const bindBaseImages = (
  document: GltfDocument,
  materialByTextureId: ReadonlyMap<string, number>,
): Pick<BoundGltf, 'baseImages' | 'materialByTextureId'> => {
  const bindings = new Map<string, { textureIndex: number; imageIndex: number }>();
  for (const [id, material] of materialByTextureId) {
    const textureIndex =
      document.materials?.[material]?.pbrMetallicRoughness.baseColorTexture?.index;
    if (textureIndex === undefined) throw new TypeError(`Missing base material texture for ${id}`);
    const imageIndex = document.textures?.[textureIndex]?.source;
    if (imageIndex === undefined) throw new TypeError(`Missing base texture for ${id}`);
    bindings.set(id, { textureIndex, imageIndex });
  }
  return { materialByTextureId, baseImages: bindings };
};
