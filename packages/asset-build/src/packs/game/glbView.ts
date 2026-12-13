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

const fitsRange = (offset: number, length: number, capacity: number): boolean =>
  Number.isSafeInteger(offset) &&
  offset >= 0 &&
  Number.isSafeInteger(length) &&
  length > 0 &&
  length <= capacity - offset;

export const decodeViewBytes = (bv: GlbBufferView, binChunk: Uint8Array): Uint8Array | null => {
  const meshopt = bv.extensions?.EXT_meshopt_compression;
  const start = bv.byteOffset ?? 0;
  if (!meshopt) {
    if ((bv.buffer ?? 0) !== 0 || !fitsRange(start, bv.byteLength, binChunk.byteLength)) {
      return null;
    }
    return binChunk.subarray(start, start + bv.byteLength);
  }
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
