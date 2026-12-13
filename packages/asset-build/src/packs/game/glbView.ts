import {
  decodeMeshoptGltfView,
  meshoptDecodedSize,
  type MeshoptViewSpec,
} from '@ashfox/engine-core/exports/atlas';

export interface GlbBufferView {
  buffer?: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
  extensions?: {
    EXT_meshopt_compression?: MeshoptViewSpec & {
      buffer: number;
      byteOffset: number;
      byteLength: number;
    };
  };
}

export const fitsRange = (offset: number, length: number, capacity: number): boolean =>
  Number.isSafeInteger(offset) &&
  offset >= 0 &&
  Number.isSafeInteger(length) &&
  length > 0 &&
  length <= capacity - offset;

const physicalBytes = (bv: GlbBufferView, bin: Uint8Array): Uint8Array | null => {
  const start = bv.byteOffset ?? 0;
  if ((bv.buffer ?? 0) !== 0 || !fitsRange(start, bv.byteLength, bin.byteLength)) return null;
  return bin.subarray(start, start + bv.byteLength);
};

/** Identity within one borrowed BIN, including aliases through different view indices. */
export const rangeKey = (bytes: Uint8Array) => `${bytes.byteOffset}:${bytes.byteLength}`;

export const embeddedPngBytes = (
  image: { readonly mimeType?: string; readonly bufferView?: number } | undefined,
  views: readonly GlbBufferView[] | undefined,
  bin: Uint8Array,
): Uint8Array | null => {
  if (image?.mimeType !== 'image/png' || image.bufferView === undefined) return null;
  const bv = views?.[image.bufferView];
  return bv && !bv.extensions?.EXT_meshopt_compression ? physicalBytes(bv, bin) : null;
};

export const decodeViewBytes = (bv: GlbBufferView, binChunk: Uint8Array): Uint8Array | null => {
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  const start = bv.byteOffset ?? 0;
  if (!meshopt) return physicalBytes(bv, binChunk);
  if (
    meshopt.buffer !== 0 ||
    meshopt.mode !== 'ATTRIBUTES' ||
    !fitsRange(start, bv.byteLength, Number.MAX_SAFE_INTEGER) ||
    !fitsRange(meshopt.byteOffset, meshopt.byteLength, binChunk.byteLength)
  ) {
    return null;
  }
  if (meshoptDecodedSize(meshopt) !== bv.byteLength) return null;
  const compressed = binChunk.subarray(meshopt.byteOffset, meshopt.byteOffset + meshopt.byteLength);
  return decodeMeshoptGltfView(compressed, meshopt);
};
