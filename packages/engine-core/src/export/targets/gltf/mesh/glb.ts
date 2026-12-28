import { align4, decodeUtf8, encodeUtf8 } from '@ashfox/internal-contracts';
import type { ModelArmorMeta, ModelRigMeta } from '../../../../hooks/armor/contract';
import type { CompiledGltf, GltfDocument } from '../contract';
import { glbByteLength } from './binary';
import { compressGltfWithMeshoptSync, requireMeshopt } from './meshopt';
import { canonicalJsonString } from '../../../../canonicalJson';

const GLB_MAGIC = 0x46546c67;
const GLB_VERSION = 2;
const JSON_CHUNK_TYPE = 0x4e4f534a;
const BIN_CHUNK_TYPE = 0x004e4942;

interface ParsedGlbContainer<TJson = Record<string, unknown>> {
  readonly gltf: TJson;
  readonly binChunk: Uint8Array;
}

const copyPadded = (
  target: Uint8Array,
  offset: number,
  source: Uint8Array,
  paddedLength: number,
  padding: number,
): void => {
  target.set(source, offset);
  target.fill(padding, offset + source.byteLength, offset + paddedLength);
};

/** Parses a glTF 2.0 binary (GLB) container into its JSON object and borrowed BIN view. */
export const parseGlbContainer = <TJson = Record<string, unknown>>(
  bytes: Uint8Array,
): ParsedGlbContainer<TJson> | null => {
  if (bytes.byteLength < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC || view.getUint32(4, true) !== GLB_VERSION) {
    return null;
  }
  const total = Math.min(bytes.byteLength, view.getUint32(8, true));
  let offset = 12;
  let gltf: TJson | undefined;
  let binChunk: Uint8Array | undefined;
  while (offset + 8 <= total) {
    const len = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const end = offset + 8 + len;
    if (end > total) return null;
    if (type === JSON_CHUNK_TYPE && !gltf) {
      gltf = JSON.parse(decodeUtf8(bytes.subarray(offset + 8, end))) as TJson;
    } else if (type === BIN_CHUNK_TYPE && !binChunk) {
      // Borrow a pure Uint8Array view into the caller's bytes without copying the BIN chunk.
      binChunk = new Uint8Array(bytes.buffer, bytes.byteOffset + offset + 8, len);
    }
    offset = end;
  }
  return gltf ? { gltf, binChunk: binChunk ?? new Uint8Array(0) } : null;
};

interface GlbBinaryPlan {
  readonly byteLength: number;
  readonly ranges: readonly { readonly offset: number; readonly bytes: Uint8Array }[];
}

/** Encodes a glTF JSON payload and optional BIN chunk into a canonical aligned GLB container. */
export const encodeGlbContainer = (
  gltf: unknown,
  binary: Uint8Array | GlbBinaryPlan,
): Uint8Array => {
  const json = encodeUtf8(canonicalJsonString(gltf));
  const jsonLength = align4(json.byteLength);
  const binaryLength = align4(binary.byteLength);
  const totalLength = glbByteLength(json.byteLength, binary.byteLength);
  const result = new Uint8Array(totalLength);
  const view = new DataView(result.buffer);

  view.setUint32(0, GLB_MAGIC, true);
  view.setUint32(4, GLB_VERSION, true);
  view.setUint32(8, totalLength, true);
  view.setUint32(12, jsonLength, true);
  view.setUint32(16, JSON_CHUNK_TYPE, true);
  copyPadded(result, 20, json, jsonLength, 0x20);

  if (binaryLength > 0) {
    const chunkOffset = 20 + jsonLength;
    view.setUint32(chunkOffset, binaryLength, true);
    view.setUint32(chunkOffset + 4, BIN_CHUNK_TYPE, true);
    // The fresh allocation already supplies zeroes between ranges and at the tail.
    const start = chunkOffset + 8;
    if (binary instanceof Uint8Array) result.set(binary, start);
    else {
      const target = result.subarray(start, start + binary.byteLength);
      for (const { offset, bytes } of binary.ranges) target.set(bytes, offset);
    }
  }

  return result;
};

/** Reads `extensionsRequired` from a GLB container's JSON chunk without copying BIN data. */
export const readGlbRequiredExtensions = (bytes: Uint8Array): readonly string[] =>
  parseGlbContainer<{ extensionsRequired?: readonly string[] }>(bytes)?.gltf.extensionsRequired ??
  [];

interface GlbAshfoxMeta {
  readonly states?: import('../../../../model/compiled').CompiledModel['states'];
  readonly rig?: ModelRigMeta;
  readonly armor?: ModelArmorMeta;
}

/** Reads `extras.ashfox.{states, rig, armor}` from a GLB container's JSON chunk without copying BIN data. */
export const readGlbAshfoxMeta = (bytes: Uint8Array): GlbAshfoxMeta => {
  const ashfox = parseGlbContainer<{
    extras?: { readonly ashfox?: GlbAshfoxMeta };
  }>(bytes)?.gltf.extras?.ashfox;
  if (!ashfox) return {};
  return {
    ...(ashfox.states ? { states: ashfox.states } : {}),
    ...(ashfox.rig ? { rig: ashfox.rig } : {}),
    ...(ashfox.armor ? { armor: ashfox.armor } : {}),
  };
};

export const buildGlb = (document: GltfDocument, binary: Uint8Array): Uint8Array =>
  encodeGlbContainer(document, binary);

/** Compresses a compiled glTF document synchronously with Meshopt and encodes the final GLB. */
export const finalizeGlbSync = (compiled: CompiledGltf): Uint8Array => {
  const compressed = compressGltfWithMeshoptSync(compiled);
  return buildGlb(compressed.document, compressed.binary);
};

/** The world gate measures the delivered container, after image removal and chunk alignment. */
export const encodeRegionalGlb = (compiled: CompiledGltf): Uint8Array => {
  const { document, binary } = compiled;
  const bytes = buildGlb(document, binary);
  if (
    bytes.length < 2048 ||
    document.extensionsUsed?.includes('EXT_meshopt_compression') ||
    !document.meshes?.some((mesh) => mesh.primitives.length)
  )
    return bytes;
  const packed = requireMeshopt(compiled);
  return buildGlb(packed.document, packed.binary);
};
