import type { HooksDocument } from '../../../../hooks/contract';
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

export interface GltfResolvedExportOptions {
  resolveBlob: BlobResolver;
  readonly includeLods?: boolean;
  readonly preservePartNodes?: boolean;
  readonly hooks?: HooksDocument;
  readonly rigContract?: string;
  readonly rigSockets?: readonly RigSocketAuthoringTelemetry[];
}

const BUILTIN_UINT8_ARRAY_PROTOTYPE = Uint8Array.prototype;
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(BUILTIN_UINT8_ARRAY_PROTOTYPE);
const typedArrayTag = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  Symbol.toStringTag,
)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'length')!.get!;
const setBytes = BUILTIN_UINT8_ARRAY_PROTOTYPE.set;

const copyExactBytes = (value: unknown): Uint8Array | null => {
  if (
    !ArrayBuffer.isView(value) ||
    Object.getPrototypeOf(value) !== BUILTIN_UINT8_ARRAY_PROTOTYPE ||
    typedArrayTag.call(value) !== 'Uint8Array' ||
    Object.getOwnPropertySymbols(value).length !== 0
  ) {
    return null;
  }
  const length: number = typedArrayLength.call(value);
  // Closed-contract anti-spoof: genuine Uint8Array keys are "0".."length-1"; rejects extra own fields.
  if (Reflect.ownKeys(value).length !== length) return null;
  const result = new Uint8Array(length);
  // Genuine Uint8Array indexed elements cannot be holes, accessors or non-byte
  // values. The intrinsic copy avoids per-byte descriptors and user iterators.
  try {
    setBytes.call(result, value as Uint8Array);
  } catch {
    return null;
  }
  return result;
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

const assertResolvedMetadata = (
  texture: TextureAsset,
  bytes: Uint8Array,
  contentType: unknown,
): string => {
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
      `Resolved texture "${texture.id}" has content type "${String(contentType)}", expected "${texture.source.contentType}".`,
    );
  }
  if (texture.source.byteLength !== undefined && bytes.byteLength !== texture.source.byteLength) {
    throw new BlobResolutionError(
      'blob.byte_length_mismatch',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" has ${bytes.byteLength} bytes, expected ${texture.source.byteLength}.`,
    );
  }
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
  return contentType;
};

const verifiedResolvedBlobs = new WeakMap<ResolvedBlob, string>();

const resolvedAuthorityKey = (texture: TextureAsset): string =>
  `${texture.id}\u0000${texture.source.contentType}\u0000${texture.source.byteLength ?? ''}\u0000${texture.source.contentHash}`;

export const validateResolvedTexture = (
  texture: TextureAsset,
  resolved: ResolvedBlob,
): ResolvedBlob => {
  const { bytesDescriptor, typeDescriptor } = readResolvedDescriptors(texture, resolved);
  const bytes = copyExactBytes(bytesDescriptor.value);
  if (bytes === null) {
    throw new BlobResolutionError(
      'blob.invalid_bytes',
      texture.id,
      texture.source,
      `Resolved texture "${texture.id}" did not provide exact dense bytes.`,
    );
  }
  const contentType = assertResolvedMetadata(texture, bytes, typeDescriptor.value);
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
  return validateResolvedTexture(texture, resolved);
};

const resolveTexture = async (
  texture: TextureAsset,
  resolveBlob: BlobResolver,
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
  return [texture.id, validateResolvedTexture(texture, resolved)];
};

export const resolveGltfTextures = async (
  document: ProjectDocument,
  resolveBlob: BlobResolver,
): Promise<ReadonlyMap<AssetId, ResolvedBlob>> => {
  const entries = await Promise.all(
    orderedTextures(document).map((texture) => resolveTexture(texture, resolveBlob)),
  );
  return new Map(entries);
};
