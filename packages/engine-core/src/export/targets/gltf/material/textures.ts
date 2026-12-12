import type { ResolvedCamera } from '../../../../../../../library/sdk/spec/camera';
import type { ResolvedLook } from '../../../../../../../library/sdk/spec/look';
import type { HooksDocument } from '../../../../hooks/contract';
import type { ModelCompileProduct } from '../../../../compiler/directory/models';
import type { AssetId, ProjectDocument, TextureAsset } from '../../../../model';
import type { RigSocketAuthoringTelemetry } from '../../../../model/telemetry';
import {
  BlobResolutionError,
  ExportMaterializationRequiredError,
  type BlobResolver,
  type ResolvedBlob,
} from '../../../contract';
import { sha256ByteDigest } from '../../../../provenance/digest';
import { compareText } from '@ashfox/internal-contracts';

export interface GltfExportMetadata {
  readonly hooks?: HooksDocument;
  readonly camera?: ResolvedCamera;
  readonly look?: ResolvedLook;
  readonly rigContract?: string;
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
}

/** A compiled product supplies its metadata as one authority, never an override. */
export type GltfResolvedExportOptions = {
  readonly resolveBlob: BlobResolver;
  readonly includeLods?: boolean;
  readonly preservePartNodes?: boolean;
} & (
  | (GltfExportMetadata & { readonly compiledModel?: never })
  | ({
      readonly compiledModel: ModelCompileProduct;
    } & { readonly [K in keyof GltfExportMetadata]?: never })
);

const BUILTIN_UINT8_ARRAY_PROTOTYPE = Uint8Array.prototype;
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(BUILTIN_UINT8_ARRAY_PROTOTYPE);
const typedArrayTag = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  Symbol.toStringTag,
)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'length')!.get!;
const setBytes = BUILTIN_UINT8_ARRAY_PROTOTYPE.set;

/**
 * Largest encoded texture: a 4096x4096 RGBA8 raster (64 MiB) whose every byte takes a 9-bit
 * fixed-Huffman code is 72 MiB; the remainder covers scanline filters and container metadata.
 */
const MAX_TEXTURE_BYTES = 80 * 1024 * 1024;
/** Detached snapshot bytes one GLB export may hold across all of its textures. */
const MAX_EXPORT_TEXTURE_BYTES = 256 * 1024 * 1024;

/** Mutable allowance shared by every snapshot taken for one export. */
interface TextureByteBudget {
  remainingBytes: number;
}

/**
 * Reads the intrinsic length of a genuine Uint8Array in constant time. Own string keys are never
 * enumerated: that costs one key per byte, and the detached snapshot drops any extra field.
 * Detached buffers report zero length, and no encoded image is empty, so zero is rejected.
 */
const exactByteLength = (value: unknown): number | null => {
  if (
    !ArrayBuffer.isView(value) ||
    Object.getPrototypeOf(value) !== BUILTIN_UINT8_ARRAY_PROTOTYPE ||
    typedArrayTag.call(value) !== 'Uint8Array' ||
    Object.getOwnPropertySymbols(value).length !== 0
  ) {
    return null;
  }
  const length: number = typedArrayLength.call(value);
  return length === 0 ? null : length;
};

export const orderedTextures = (document: ProjectDocument): TextureAsset[] =>
  Object.values(document.textures).sort((left, right) => compareText(left.id, right.id));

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

const verifiedResolvedBlobs = new WeakMap<ResolvedBlob, string>();

const resolvedAuthorityKey = (texture: TextureAsset): string =>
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

export const requireResolvedTexture = (
  texture: TextureAsset,
  resolvedTextures: ReadonlyMap<AssetId, ResolvedBlob> | undefined,
): ResolvedBlob => {
  const resolved = resolvedTextures?.get(texture.id);
  if (!resolved) {
    throw new ExportMaterializationRequiredError(
      `Embedded GLB export requires resolved bytes for texture "${texture.id}".`,
    );
  }
  if (
    Object.isFrozen(resolved) &&
    verifiedResolvedBlobs.get(resolved) === resolvedAuthorityKey(texture)
  ) {
    return resolved;
  }
  return validateResolvedTexture(texture, resolved, {
    remainingBytes: MAX_TEXTURE_BYTES,
  });
};

const resolveTexture = async (
  texture: TextureAsset,
  resolveBlob: BlobResolver,
  budget: TextureByteBudget,
): Promise<readonly [AssetId, ResolvedBlob]> => {
  let resolved: ResolvedBlob | null;
  try {
    resolved = await resolveBlob(texture.source);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new BlobResolutionError(
      'blob.read_failed',
      texture.id,
      texture.source,
      `Failed to resolve texture "${texture.id}": ${reason}`,
    );
  }
  if (!resolved) {
    throw new BlobResolutionError(
      'blob.not_found',
      texture.id,
      texture.source,
      `Texture blob "${texture.source.bucket}/${texture.source.key}" was not found.`,
    );
  }
  return [texture.id, validateResolvedTexture(texture, resolved, budget)];
};

export const resolveGltfTextures = async (
  document: ProjectDocument,
  resolveBlob: BlobResolver,
): Promise<ReadonlyMap<AssetId, ResolvedBlob>> => {
  const budget: TextureByteBudget = {
    remainingBytes: MAX_EXPORT_TEXTURE_BYTES,
  };
  const entries = await Promise.all(
    orderedTextures(document).map((texture) => resolveTexture(texture, resolveBlob, budget)),
  );
  return new Map(entries);
};
