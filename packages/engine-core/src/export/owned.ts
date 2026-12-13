import { sha256ByteDigest } from '../provenance/digest';
import { encodeCanonicalPngWithDigest } from '../textures/textureRecipe/png';
import { rasterizeTexture } from '../textures/textureRecipe/raster';
import type { ExportAdaptedDocument, ExportTextureAsset } from './adapter';
import type { BaseTextureBinding } from './adapter/contract';
import type { BinaryExportFile } from './contract';
import type { CompiledGltf } from './targets/gltf/build';
import { buildGlb } from './targets/gltf/mesh/glb';

const encoderKey = Symbol();

// Only encoder results may enter this handoff. No factory accepts finished bytes.
class OwnedBinaryFile<Kind extends 'owned-png' | 'owned-glb'> {
  #bytes: Uint8Array | undefined;

  private constructor(
    key: typeof encoderKey,
    readonly kind: Kind,
    readonly path: string,
    readonly role: BinaryExportFile['role'],
    readonly contentType: BinaryExportFile['contentType'],
    bytes: Uint8Array,
    readonly textureBinding: Kind extends 'owned-png' ? BaseTextureBinding : null,
  ) {
    if (key !== encoderKey) throw new TypeError('Only encoders may create owned files.');
    this.#bytes = bytes;
    Object.freeze(this);
  }

  static png(
    document: ExportAdaptedDocument,
    texture: ExportTextureAsset,
    path: string,
    binding: BaseTextureBinding,
  ) {
    const { bytes, digest } = encodeCanonicalPngWithDigest(rasterizeTexture(document, texture));
    if (texture.source.contentHash !== digest || texture.source.byteLength !== bytes.byteLength) {
      throw new Error(`Texture "${texture.id}" failed canonical PNG lineage validation.`);
    }
    return new OwnedBinaryFile(
      encoderKey,
      'owned-png',
      path,
      'texture',
      'image/png',
      bytes,
      binding,
    );
  }

  static glb(
    file: Pick<BinaryExportFile, 'path' | 'role' | 'contentType'>,
    compiled: CompiledGltf,
  ) {
    return new OwnedBinaryFile(
      encoderKey,
      'owned-glb',
      file.path,
      file.role,
      file.contentType,
      buildGlb(compiled.document, compiled.binary),
      null,
    );
  }

  #requireBytes(): Uint8Array {
    if (!this.#bytes) throw new TypeError('Owned binary file has already been transferred.');
    return this.#bytes;
  }

  digest(): string {
    return sha256ByteDigest(this.#requireBytes());
  }

  static take(file: OwnedExportFile): BinaryExportFile {
    const data = file.#requireBytes();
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

export const encodeOwnedPng = OwnedBinaryFile.png;
export const encodeOwnedGlb = OwnedBinaryFile.glb;
export const takeOwnedFile = OwnedBinaryFile.take;
export type OwnedExportFile = ReturnType<typeof encodeOwnedPng | typeof encodeOwnedGlb>;
