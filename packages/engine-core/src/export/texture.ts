import type { ProjectDocument, TextureAsset } from '../model';
import { rasterizeTexture } from '../textures/textureRecipe/raster';
import { encodeCanonicalPng, encodeCanonicalPngWithDigest } from '../textures/textureRecipe/png';
import type { BlobCopyExportFile, BinaryExportFile } from './contract';
import type { ExportAdaptedDocument, ExportTextureAsset } from './adapter';

// An internal, single-use handoff: the encoder's non-aliasing bytes are never
// exposed as a caller-owned BinaryExportFile before bundle assembly.
class OwnedPngFile {
  readonly kind = 'owned-png';
  readonly role = 'texture';
  readonly contentType = 'image/png';
  #bytes: Uint8Array | undefined;

  constructor(
    readonly path: string,
    bytes: Uint8Array,
  ) {
    this.#bytes = bytes;
    Object.freeze(this);
  }

  static take(file: OwnedPngFile): BinaryExportFile {
    const data = file.#bytes;
    if (data === undefined) {
      throw new TypeError('Owned PNG file has already been transferred.');
    }
    file.#bytes = undefined;
    return Object.freeze({
      kind: 'binary',
      role: file.role,
      path: file.path,
      contentType: file.contentType,
      data,
    });
  }
}

export type MaterializedTextureFile = BlobCopyExportFile | OwnedPngFile;
export const takeOwnedPngFile = OwnedPngFile.take;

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
): MaterializedTextureFile => {
  if (texture.raster !== undefined) {
    const { bytes, digest } = encodeCanonicalPngWithDigest(rasterizeTexture(document, texture));
    if (texture.source.contentHash !== digest || texture.source.byteLength !== bytes.byteLength) {
      throw new Error(`Texture "${texture.id}" failed canonical PNG lineage validation.`);
    }
    return new OwnedPngFile(path, bytes);
  }
  return {
    kind: 'blob-copy',
    role: 'texture',
    path,
    contentType: texture.source.contentType,
    source: texture.source,
  };
};
