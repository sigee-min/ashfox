/** The KTX2 container of the regional arrays: the levels of encoded layers, joined into one 2D array. */

interface ParsedKtx2 {
  readonly header: Uint8Array;
  readonly dfd: Uint8Array;
  readonly kvd: Uint8Array;
  readonly sgd: Uint8Array;
  readonly levelCount: number;
  readonly levels: readonly Uint8Array[];
}

const parseKtx2Container = (bytes: Uint8Array): ParsedKtx2 => {
  if (bytes.byteLength < 80) throw new Error('Truncated KTX2 container');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const levelCount = view.getUint32(40, true);
  const dfdOff = view.getUint32(48, true);
  const dfdLen = view.getUint32(52, true);
  const kvdOff = view.getUint32(56, true);
  const kvdLen = view.getUint32(60, true);
  const sgdOff = Number(view.getBigUint64(64, true));
  const sgdLen = Number(view.getBigUint64(72, true));
  const levels: Uint8Array[] = [];
  for (let lv = 0; lv < levelCount; lv += 1) {
    const off = 80 + lv * 24;
    const byteOffset = Number(view.getBigUint64(off, true));
    const byteLength = Number(view.getBigUint64(off + 8, true));
    levels.push(bytes.subarray(byteOffset, byteOffset + byteLength));
  }
  return {
    header: bytes.subarray(0, 80),
    dfd: dfdLen > 0 ? bytes.subarray(dfdOff, dfdOff + dfdLen) : new Uint8Array(0),
    kvd: kvdLen > 0 ? bytes.subarray(kvdOff, kvdOff + kvdLen) : new Uint8Array(0),
    sgd: sgdLen > 0 ? bytes.subarray(sgdOff, sgdOff + sgdLen) : new Uint8Array(0),
    levelCount,
    levels,
  };
};

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const p of parts) total += p.byteLength;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
};

const alignUp = (value: number, align: number): number => (value + align - 1) & ~(align - 1);

/** A level of the output: its bytes under Zstd, and how many they are without. */
interface Ktx2Level {
  readonly data: Uint8Array;
  readonly uncompressedLen: number;
}

/**
 * The uncompressed bytes of every mip level of a 2D array, from single-level UASTC KTX2 files:
 * `layers[i][l]` is level `l` of layer `i`.
 */
export const ktx2LayerLevels = (
  layers: readonly (readonly Uint8Array[])[],
): readonly Uint8Array[] => {
  const parsed = layers.map((levels) =>
    levels.map((bytes) => parseKtx2Container(bytes).levels[0]!),
  );
  return parsed[0]!.map((_, level) => concatBytes(parsed.map((levels) => levels[level]!)));
};

/**
 * One spec-compliant KTX2 v2.0 2D array with Zstd levels. The formats come from `template`, a
 * UASTC KTX2 file of the size of the largest level.
 */
export const writeKtx2Array = (
  template: Uint8Array,
  layerCount: number,
  compressedLevels: readonly Ktx2Level[],
): Uint8Array => {
  const first = parseKtx2Container(template);
  const levelCount = compressedLevels.length;
  const indexEnd = 80 + levelCount * 24;
  const dfdOff = first.dfd.byteLength > 0 ? indexEnd : 0;
  let cursor = indexEnd + first.dfd.byteLength;
  const kvdOff = first.kvd.byteLength > 0 ? alignUp(cursor, 4) : 0;
  if (kvdOff > 0) cursor = kvdOff + first.kvd.byteLength;
  const sgdOff = first.sgd.byteLength > 0 ? alignUp(cursor, 8) : 0;
  if (sgdOff > 0) cursor = sgdOff + first.sgd.byteLength;

  // Khronos KTX2 §3.9 stores mip levels from smallest (levelCount - 1) to largest (0).
  const levelOffsets = new Array<number>(levelCount);
  for (let lv = levelCount - 1; lv >= 0; lv -= 1) {
    levelOffsets[lv] = cursor;
    cursor += compressedLevels[lv]!.data.byteLength;
  }
  const out = new Uint8Array(cursor);
  out.set(first.header, 0);
  const view = new DataView(out.buffer);
  view.setUint32(28, 0, true);
  view.setUint32(32, layerCount, true);
  view.setUint32(36, 1, true);
  view.setUint32(40, levelCount, true);
  view.setUint32(44, 2, true); // Zstd supercompression
  view.setUint32(48, dfdOff, true);
  view.setUint32(52, first.dfd.byteLength, true);
  view.setUint32(56, kvdOff, true);
  view.setUint32(60, first.kvd.byteLength, true);
  view.setBigUint64(64, BigInt(sgdOff), true);
  view.setBigUint64(72, BigInt(first.sgd.byteLength), true);
  for (let lv = 0; lv < levelCount; lv += 1) {
    const off = 80 + lv * 24;
    view.setBigUint64(off, BigInt(levelOffsets[lv]!), true);
    view.setBigUint64(off + 8, BigInt(compressedLevels[lv]!.data.byteLength), true);
    view.setBigUint64(off + 16, BigInt(compressedLevels[lv]!.uncompressedLen), true);
    out.set(compressedLevels[lv]!.data, levelOffsets[lv]!);
  }
  if (dfdOff > 0) out.set(first.dfd, dfdOff);
  if (kvdOff > 0) out.set(first.kvd, kvdOff);
  if (sgdOff > 0) out.set(first.sgd, sgdOff);
  return out;
};
