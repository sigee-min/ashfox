import { exactByteLength } from '../../../../textures/limits';
import type { TextureAsset } from '../../../../model';
import { BlobResolutionError, type ResolvedBlob } from '../../../contract';
import { sha256ByteDigest } from '../../../../provenance/digest';

const setBytes = Uint8Array.prototype.set;

/**
 * Largest encoded texture: a 4096x4096 RGBA8 raster (64 MiB) whose every byte takes a 9-bit
 * fixed-Huffman code is 72 MiB; the remainder covers scanline filters and container metadata.
 */
export const MAX_TEXTURE_BYTES = 80 * 1024 * 1024;

/** Mutable allowance shared by every snapshot taken for one export. */
export interface TextureByteBudget {
  remainingBytes: number;
}

const readResolvedDescriptors = (
  texture: TextureAsset,
  resolved: ResolvedBlob,
): { bytesDescriptor: PropertyDescriptor; typeDescriptor: PropertyDescriptor } => {
  if (
    typeof resolved !== 'object' ||
    resolved === null ||
    Object.getPrototypeOf(resolved) !== Object.prototype ||
    Reflect.ownKeys(resolved).length !== 2 ||
    !Object.prototype.hasOwnProperty.call(resolved, 'bytes') ||
    !Object.prototype.hasOwnProperty.call(resolved, 'contentType')
  ) {
    throw new BlobResolutionError(
      'blob.invalid_bytes',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" must be one exact data object.`,
    );
  }
  const bytesDescriptor = Object.getOwnPropertyDescriptor(resolved, 'bytes');
  const typeDescriptor = Object.getOwnPropertyDescriptor(resolved, 'contentType');
  if (
    bytesDescriptor === undefined ||
    !bytesDescriptor.enumerable ||
    !('value' in bytesDescriptor) ||
    typeDescriptor === undefined ||
    !typeDescriptor.enumerable ||
    !('value' in typeDescriptor)
  ) {
    throw new BlobResolutionError(
      'blob.invalid_bytes',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" did not provide Uint8Array bytes.`,
    );
  }
  return { bytesDescriptor, typeDescriptor };
};

const requireContentType = (texture: TextureAsset, contentType: unknown): string => {
  if (typeof contentType !== 'string') {
    throw new BlobResolutionError(
      'blob.content_type_mismatch',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" content type must be a primitive string.`,
    );
  }
  if (contentType !== texture.source.contentType) {
    throw new BlobResolutionError(
      'blob.content_type_mismatch',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" has content type "${contentType}", expected "${texture.source.contentType}".`,
    );
  }
  return contentType;
};

/** Admits a byte length before any snapshot is allocated and charges it to the export budget. */
const reserveTextureBytes = (
  texture: TextureAsset,
  byteLength: number,
  budget: TextureByteBudget,
): void => {
  if (texture.source.byteLength !== undefined && byteLength !== texture.source.byteLength) {
    throw new BlobResolutionError(
      'blob.byte_length_mismatch',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" has ${byteLength} bytes, expected ${texture.source.byteLength}.`,
    );
  }
  if (byteLength > MAX_TEXTURE_BYTES) {
    throw new BlobResolutionError(
      'blob.byte_limit_exceeded',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" has ${byteLength} bytes, above the ${MAX_TEXTURE_BYTES}-byte texture limit.`,
    );
  }
  if (byteLength > budget.remainingBytes) {
    throw new BlobResolutionError(
      'blob.byte_limit_exceeded',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" has ${byteLength} bytes, but only ${budget.remainingBytes} remain in the export texture budget.`,
    );
  }
  budget.remainingBytes -= byteLength;
};

const assertContentHash = (texture: TextureAsset, bytes: Uint8Array): void => {
  if (
    /^sha256:[0-9a-f]{64}$/u.test(texture.source.contentHash) &&
    sha256ByteDigest(bytes) !== texture.source.contentHash
  ) {
    throw new BlobResolutionError(
      'blob.content_hash_mismatch',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" does not match its SHA-256 authority.`,
    );
  }
};

export const verifiedResolvedBlobs = new WeakMap<ResolvedBlob, string>();

export const resolvedAuthorityKey = (texture: TextureAsset): string =>
  `${texture.id}\u0000${texture.source.contentType}\u0000${texture.source.byteLength ?? ''}\u0000${texture.source.contentHash}`;

const copySnapshotBytes = (
  texture: TextureAsset,
  source: Uint8Array,
  byteLength: number,
  budget: TextureByteBudget,
): Uint8Array => {
  const bytes = new Uint8Array(byteLength);
  try {
    // The intrinsic copy never consults caller iterators, accessors or species.
    setBytes.call(bytes, source);
  } catch {
    budget.remainingBytes += byteLength;
    throw new BlobResolutionError(
      'blob.invalid_bytes',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" could not be snapshotted as exact dense bytes.`,
    );
  }
  return bytes;
};

export const validateResolvedTexture = (
  texture: TextureAsset,
  resolved: ResolvedBlob,
  budget: TextureByteBudget,
): ResolvedBlob => {
  const { bytesDescriptor, typeDescriptor } = readResolvedDescriptors(texture, resolved);
  const byteLength = exactByteLength(bytesDescriptor.value);
  if (byteLength === null) {
    throw new BlobResolutionError(
      'blob.invalid_bytes',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" did not provide exact dense bytes.`,
    );
  }
  const contentType = requireContentType(texture, typeDescriptor.value);
  reserveTextureBytes(texture, byteLength, budget);
  const bytes = copySnapshotBytes(texture, bytesDescriptor.value, byteLength, budget);
  assertContentHash(texture, bytes);
  const sealed = Object.freeze({ bytes, contentType });
  verifiedResolvedBlobs.set(sealed, resolvedAuthorityKey(texture));
  return sealed;
};
