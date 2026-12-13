import type { ProjectDocument, TextureAsset } from '../model';
import { rasterizeTexture } from '../textures/textureRecipe/raster';
import { encodeCanonicalPng } from '../textures/textureRecipe/png';
import type { BlobCopyExportFile } from './contract';
import type { ExportAdaptedDocument, ExportTextureAsset } from './adapter';
import type { BaseTextureBinding } from './adapter/contract';
import { encodeOwnedPng } from './owned';

export type MaterializedTextureFile =
  | (BlobCopyExportFile & { readonly textureBinding: BaseTextureBinding })
  | ReturnType<typeof encodeOwnedPng>;

export const canonicalTextureBytes = (
  document: ProjectDocument,
  texture: TextureAsset,
): Uint8Array => encodeCanonicalPng(rasterizeTexture(document, texture));

/** Inline raster textures are emitted as canonical PNG bytes. External
 * textures remain blob references and must be resolved by the delivery host. */
export const createTextureExportFile = (
  document: ExportAdaptedDocument,
  texture: ExportTextureAsset,
  path: string,
  binding: BaseTextureBinding,
): MaterializedTextureFile => {
  if (texture.raster !== undefined) {
    return encodeOwnedPng(document, texture, path, binding);
  }
  return {
    kind: 'blob-copy',
    textureBinding: binding,
    role: 'texture',
    path,
    contentType: texture.source.contentType,
    source: texture.source,
  };
};
