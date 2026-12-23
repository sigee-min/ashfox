import {
  extractReachableWorldLayerIndex,
  extractTerrainLayerSlice,
  type MeshoptDecodeFn,
  type TerrainChannelMode,
  type TerrainLayerIndex,
} from '@ashfox/engine-core/exports/world';
import { encodeUtf8 } from '@ashfox/internal-contracts';
import { unzlibSync } from 'fflate';
import {
  WORLD_DELIVERY_MAX_FILE_BYTES,
  WORLD_TERRAIN_ARRAYS_ENCODER_ID,
  WORLD_TERRAIN_ARRAYS_FILE,
  WORLD_TERRAIN_ARRAYS_FORMAT,
  WORLD_TERRAIN_ARRAYS_VERSION,
  WORLD_TERRAIN_ARRAY_PROFILE,
  WORLD_TERRAIN_ARRAY_SLOTS,
  validateKtx2Header,
  validateTerrainArraysDescriptor,
  type TerrainArraySlotId,
  type TerrainArraySlotRecord,
  type TerrainArraysDescriptor,
} from '../../../../library/sdk/spec/worldDelivery';
import { digest, json } from '../../shared/digest';
import { BuildFailure, type Artifact } from '../contract';
import { terrainArraysGenerationOf } from '../receipt';

export interface TerrainArraySlotSpec {
  readonly id: TerrainArraySlotId;
  readonly sourcePath: string;
  readonly outputPath: string;
  readonly srgb: boolean;
  readonly hasAlpha: boolean;
  readonly normalRenorm: boolean;
  readonly mode: TerrainChannelMode;
}

export const TERRAIN_ARRAY_SLOT_SPECS: readonly TerrainArraySlotSpec[] = Object.freeze([
  Object.freeze({
    id: 'base',
    sourcePath: 'chunks/textures/terrain_base.png',
    outputPath: 'chunks/textures/terrain_base.ktx2',
    srgb: true,
    hasAlpha: true,
    normalRenorm: false,
    mode: 'srgb',
  }),
  Object.freeze({
    id: 'mr',
    sourcePath: 'chunks/textures/terrain_mr.png',
    outputPath: 'chunks/textures/terrain_mr.ktx2',
    srgb: false,
    hasAlpha: true,
    normalRenorm: false,
    mode: 'linear',
  }),
  Object.freeze({
    id: 'normal',
    sourcePath: 'chunks/textures/terrain_normal.png',
    outputPath: 'chunks/textures/terrain_normal.ktx2',
    srgb: false,
    hasAlpha: true,
    normalRenorm: true,
    mode: 'normal',
  }),
]);

interface DecodedRgbaImage {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

type PngRowFilterFn = (
  raw: Uint8Array,
  decoded: Uint8Array,
  src: number,
  dst: number,
  y: number,
  stride: number,
  bpp: number,
) => void;

const PNG_ROW_FILTERS: readonly PngRowFilterFn[] = [
  (raw, decoded, src, dst, _y, stride) => {
    decoded.set(raw.subarray(src, src + stride), dst);
  },
  (raw, decoded, src, dst, _y, stride, bpp) => {
    for (let x = 0; x < bpp; x += 1) decoded[dst + x] = raw[src + x]!;
    for (let x = bpp; x < stride; x += 1) {
      decoded[dst + x] = (raw[src + x]! + decoded[dst + x - bpp]!) & 255;
    }
  },
  (raw, decoded, src, dst, y, stride) => {
    if (y === 0) {
      decoded.set(raw.subarray(src, src + stride), dst);
      return;
    }
    const prev = dst - stride;
    for (let x = 0; x < stride; x += 1) {
      decoded[dst + x] = (raw[src + x]! + decoded[prev + x]!) & 255;
    }
  },
  (raw, decoded, src, dst, y, stride, bpp) => {
    const prev = dst - stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bpp ? decoded[dst + x - bpp]! : 0;
      const up = y > 0 ? decoded[prev + x]! : 0;
      decoded[dst + x] = (raw[src + x]! + ((left + up) >> 1)) & 255;
    }
  },
  (raw, decoded, src, dst, y, stride, bpp) => {
    const prev = dst - stride;
    for (let x = 0; x < stride; x += 1) {
      const left = x >= bpp ? decoded[dst + x - bpp]! : 0;
      const up = y > 0 ? decoded[prev + x]! : 0;
      const ul = x >= bpp && y > 0 ? decoded[prev + x - bpp]! : 0;
      decoded[dst + x] = (raw[src + x]! + paeth(left, up, ul)) & 255;
    }
  },
];

const unfilterPngRow = (
  raw: Uint8Array,
  decoded: Uint8Array,
  y: number,
  stride: number,
  bpp: number,
): void => {
  const filter = raw[y * (stride + 1)]!;
  const fn = PNG_ROW_FILTERS[filter];
  if (!fn) throw new Error(`Unsupported PNG filter ${filter}`);
  fn(raw, decoded, y * (stride + 1) + 1, y * stride, y, stride, bpp);
};

const expandIndexedToRgba = (
  raw: Uint8Array,
  width: number,
  height: number,
  bitDepth: number,
  stride: number,
  plte: Uint8Array | null,
  trns: Uint8Array | null,
): Uint8Array => {
  if (!plte || plte.byteLength < 3) throw new Error('Indexed PNG missing PLTE chunk');
  const rgba = new Uint8Array(width * height * 4);
  const mask = (1 << bitDepth) - 1;
  const perByte = 8 / bitDepth;
  const palCount = Math.floor(plte.byteLength / 3);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * stride;
    const outOff = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const byte = raw[rowOff + Math.floor(x / perByte)]!;
      const shift = 8 - bitDepth * ((x % perByte) + 1);
      const idx = (byte >> shift) & mask;
      if (idx >= palCount) throw new Error(`Indexed PNG palette index ${idx} out of range`);
      rgba[outOff + x * 4] = plte[idx * 3]!;
      rgba[outOff + x * 4 + 1] = plte[idx * 3 + 1]!;
      rgba[outOff + x * 4 + 2] = plte[idx * 3 + 2]!;
      rgba[outOff + x * 4 + 3] = trns && idx < trns.byteLength ? trns[idx]! : 255;
    }
  }
  return rgba;
};

const expandRgbToRgba = (rgb: Uint8Array, pixelCount: number): Uint8Array => {
  const rgba = new Uint8Array(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    rgba[i * 4] = rgb[i * 3]!;
    rgba[i * 4 + 1] = rgb[i * 3 + 1]!;
    rgba[i * 4 + 2] = rgb[i * 3 + 2]!;
    rgba[i * 4 + 3] = 255;
  }
  return rgba;
};

const extractPngChunks = (
  bytes: Uint8Array,
): {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  idat: Uint8Array[];
  plte: Uint8Array | null;
  trns: Uint8Array | null;
} => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  while (off + 8 <= bytes.byteLength) {
    const len = view.getUint32(off, false);
    const type = String.fromCharCode(
      bytes[off + 4]!,
      bytes[off + 5]!,
      bytes[off + 6]!,
      bytes[off + 7]!,
    );
    if (off + 12 + len > bytes.byteLength) throw new Error('Truncated PNG chunk');
    const data = bytes.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      const iv = new DataView(data.buffer, data.byteOffset, data.byteLength);
      width = iv.getUint32(0, false);
      height = iv.getUint32(4, false);
      bitDepth = data[8]!;
      colorType = data[9]!;
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  return { width, height, bitDepth, colorType, idat, plte, trns };
};

/** Pure RGB/RGBA/indexed PNG decoder using `fflate` (zero `node:*` imports). */
export const decodeTerrainPngRgba = (
  bytes: Uint8Array,
  inflate: (data: Uint8Array) => Uint8Array = unzlibSync,
): DecodedRgbaImage => {
  if (bytes.byteLength < 33) throw new Error('Truncated PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, false) !== 0x89504e47 || view.getUint32(4, false) !== 0x0d0a1a0a) {
    throw new Error('Invalid PNG signature');
  }
  const { width, height, bitDepth, colorType, idat, plte, trns } = extractPngChunks(bytes);
  const isRgb = bitDepth === 8 && (colorType === 6 || colorType === 2);
  const isIndexed =
    colorType === 3 && (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8);
  if (!width || !height || (!isRgb && !isIndexed)) {
    throw new Error(`Unsupported PNG format: ${width}x${height} bd=${bitDepth} ct=${colorType}`);
  }
  const raw = inflate(concatBytes(idat));
  const bpp = isIndexed ? 1 : colorType === 6 ? 4 : 3;
  const stride = isIndexed ? Math.ceil((width * bitDepth) / 8) : width * bpp;
  if (raw.byteLength < height * (stride + 1)) {
    throw new Error(
      `Truncated PNG scanlines: got ${raw.byteLength}, need ${height * (stride + 1)} (${width}x${height} bpp=${bpp})`,
    );
  }
  const decoded = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) unfilterPngRow(raw, decoded, y, stride, bpp);
  if (isIndexed) {
    return {
      width,
      height,
      data: expandIndexedToRgba(decoded, width, height, bitDepth, stride, plte, trns),
    };
  }
  return { width, height, data: bpp === 4 ? decoded : expandRgbToRgba(decoded, width * height) };
};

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

/**
 * Merges uncompressed UASTC KTX2 2D-array batches into one spec-compliant KTX2 v2.0
 * 2D-array container compressed per mip level with caller-supplied Zstd compressor.
 */
export const mergeKtx2ArrayBatches = (
  batches: readonly Uint8Array[],
  layerCount: number,
  tilePx: number,
  compressZstd: (raw: Uint8Array) => Uint8Array,
  expectedMips: number,
): Uint8Array => {
  if (batches.length === 0) throw new Error('Cannot merge zero KTX2 array batches');
  const parsed = batches.map(parseKtx2Container);
  const first = parsed[0]!;
  if (first.levelCount !== expectedMips) {
    throw new Error(`KTX2 batch mip count ${first.levelCount} !== expected ${expectedMips}`);
  }
  for (const part of parsed.slice(1)) {
    if (part.levelCount !== first.levelCount) {
      throw new Error('Mismatched mip level count across KTX2 array batches');
    }
  }
  const compressedLevels = first.levels.map((_, lv): Ktx2Level => {
    const rawLevel = concatBytes(parsed.map((p) => p.levels[lv]!));
    return { data: compressZstd(rawLevel), uncompressedLen: rawLevel.byteLength };
  });
  const out = writeKtx2Array(batches[0]!, layerCount, compressedLevels);
  const view = new DataView(out.buffer);
  view.setUint32(20, tilePx, true);
  view.setUint32(24, tilePx, true);
  validateKtx2Header(out, { tilePx, layerCount, mipLevels: expectedMips });
  return out;
};

export interface PlannedTerrainArraySlot {
  readonly spec: TerrainArraySlotSpec;
  readonly sourceSha256: string;
  readonly sourceBytes: Uint8Array;
  readonly cacheKey: string;
}

export interface PlannedTerrainArrays {
  readonly layerIndex: TerrainLayerIndex;
  readonly slots: readonly PlannedTerrainArraySlot[];
}

/** One slot for each sheet of `sources`, in the order of `specs`. */
const planTerrainSlots = (
  layerIndex: TerrainLayerIndex,
  specs: readonly TerrainArraySlotSpec[],
  sources: readonly Uint8Array[],
): readonly PlannedTerrainArraySlot[] =>
  specs.map((spec, i) => {
    const sourceBytes = sources[i]!;
    const sourceSha256 = digest(sourceBytes);
    const cacheKey = digest(
      json({
        encoder: WORLD_TERRAIN_ARRAYS_ENCODER_ID,
        profile: WORLD_TERRAIN_ARRAY_PROFILE,
        slot: spec.id,
        srgb: spec.srgb,
        normalRenorm: spec.normalRenorm,
        sourceCols: layerIndex.sourceCols,
        sourceRows: layerIndex.sourceRows,
        tilePx: layerIndex.tilePx,
        layerMap: layerIndex.sourceLayers,
        sourceSha256,
      }),
    );
    return { spec, sourceSha256, sourceBytes, cacheKey };
  });

/** Plans deterministic KTX2 terrain array encoding for a world's file list (null if no terrain sheets). */
export const planWorldTerrainArrayEncoding = (
  files: readonly Artifact[],
  meshoptDecode?: MeshoptDecodeFn,
): PlannedTerrainArrays | null => {
  const byPath = new Map(files.map((f) => [f.path, f.bytes]));
  const sources = TERRAIN_ARRAY_SLOT_SPECS.flatMap((spec) => byPath.get(spec.sourcePath) ?? []);
  if (sources.length < TERRAIN_ARRAY_SLOT_SPECS.length) return null;
  const glbs: [string, Uint8Array][] = files
    .filter((f) => f.path.endsWith('.glb'))
    .map((f) => [f.path, f.bytes]);
  const layerIndex = extractReachableWorldLayerIndex(glbs, { meshoptDecode });
  if (!layerIndex) return null;
  return { layerIndex, slots: planTerrainSlots(layerIndex, TERRAIN_ARRAY_SLOT_SPECS, sources) };
};

/** Slices one decoded PNG sheet into ordered RGBA layer buffers for encoding. */
export const sliceSlotLayers = (
  pngBytes: Uint8Array,
  layerIndex: TerrainLayerIndex,
  inflate?: (data: Uint8Array) => Uint8Array,
): Uint8Array[] => {
  const decoded = decodeTerrainPngRgba(pngBytes, inflate);
  return layerIndex.sourceLayers.map((srcIdx) =>
    extractTerrainLayerSlice(
      decoded.data,
      decoded.width,
      decoded.height,
      layerIndex.sourceCols,
      layerIndex.tilePx,
      srcIdx,
    ),
  );
};

/** Builds and validates the versioned `terrain-arrays.json` descriptor and its KTX2 artifacts. */
export const finalizeTerrainArrayArtifacts = (
  layerIndex: TerrainLayerIndex,
  encoded: readonly {
    readonly spec: TerrainArraySlotSpec;
    readonly sourceSha256: string;
    readonly bytes: Uint8Array;
  }[],
): { readonly descriptor: TerrainArraysDescriptor; readonly artifacts: readonly Artifact[] } => {
  const byId = new Map(encoded.map((e) => [e.spec.id, e]));
  const slotRecords: TerrainArraySlotRecord[] = [];
  const artifacts: Artifact[] = [];
  for (const id of WORLD_TERRAIN_ARRAY_SLOTS) {
    const item = byId.get(id);
    if (!item) throw new BuildFailure('export.terrain-arrays', `Missing encoded slot: ${id}`, 3);
    if (item.bytes.byteLength > WORLD_DELIVERY_MAX_FILE_BYTES) {
      throw new BuildFailure(
        'output.budget',
        `${item.spec.outputPath} has ${item.bytes.byteLength} bytes, maximum ${WORLD_DELIVERY_MAX_FILE_BYTES}`,
        3,
      );
    }
    validateKtx2Header(item.bytes, {
      tilePx: layerIndex.tilePx,
      layerCount: layerIndex.layerCount,
      mipLevels: layerIndex.mipLevels,
    });
    const sha256 = digest(item.bytes);
    slotRecords.push({
      id,
      path: item.spec.outputPath,
      sourcePath: item.spec.sourcePath,
      sourceSha256: item.sourceSha256,
      srgb: item.spec.srgb,
      hasAlpha: item.spec.hasAlpha,
      normalRenorm: item.spec.normalRenorm,
      size: item.bytes.byteLength,
      sha256,
    });
    artifacts.push({ path: item.spec.outputPath, bytes: item.bytes });
  }
  const base: Omit<TerrainArraysDescriptor, 'generation'> = {
    format: WORLD_TERRAIN_ARRAYS_FORMAT,
    version: WORLD_TERRAIN_ARRAYS_VERSION,
    encoder: WORLD_TERRAIN_ARRAYS_ENCODER_ID,
    profile: WORLD_TERRAIN_ARRAY_PROFILE,
    sourceCols: layerIndex.sourceCols,
    sourceRows: layerIndex.sourceRows,
    tilePx: layerIndex.tilePx,
    layerCount: layerIndex.layerCount,
    mipLevels: layerIndex.mipLevels,
    layerMap: layerIndex.sourceLayers,
    slots: slotRecords,
  };
  const generation = terrainArraysGenerationOf(base);
  const descriptor = validateTerrainArraysDescriptor(
    { ...base, generation },
    { expectedGeneration: generation },
  );
  artifacts.push({ path: WORLD_TERRAIN_ARRAYS_FILE, bytes: encodeUtf8(json(descriptor)) });
  return { descriptor, artifacts };
};

export { terrainArraysCoveragePaths } from './worldArtifacts';
