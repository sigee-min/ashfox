import { crc32 } from '@ashfox/internal-contracts';
import { sha256ByteDigest } from '../../provenance/digest';
import { zlibDeflateFixed } from './pngDeflate';
import { inflatePngScanlines, pngPredictors } from './pngHuffman';
import {
  assertCanonicalTextureRaster,
  canonicalRgbaBackingBuffer,
  isCanonicalByteView,
  type CanonicalTextureRaster,
} from './raster';

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10] as const;

const writePngChunk = (
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  type: string,
  payload: Uint8Array,
): number => {
  view.setUint32(offset, payload.length);
  for (let i = 0; i < 4; i += 1) bytes[offset + 4 + i] = type.charCodeAt(i);
  bytes.set(payload, offset + 8);
  view.setUint32(
    offset + 8 + payload.length,
    crc32(bytes, offset + 4, offset + 8 + payload.length),
  );
  return offset + 12 + payload.length;
};

const MAX_FILTER_SCRATCH = 16 * 1024 * 1024 + 8192;
let filterScratch = new Uint8Array(0);

const getFilterScratch = (length: number): Uint8Array => {
  if (length <= MAX_FILTER_SCRATCH) {
    if (filterScratch.length < length) filterScratch = new Uint8Array(length);
    return filterScratch.subarray(0, length);
  }
  return new Uint8Array(length);
};

const filterSubScanlines = (
  packed: Uint8Array,
  rowBytes: number,
  height: number,
  bpp: number,
): Uint8Array => {
  const stride = rowBytes + 1;
  const out = getFilterScratch(stride * height);
  const lead = Math.min(bpp, rowBytes);
  for (let row = 0; row < height; row += 1) {
    const outBase = row * stride;
    const inBase = row * rowBytes;
    out[outBase] = 1;
    for (let x = 0; x < lead; x += 1) out[outBase + 1 + x] = packed[inBase + x]!;
    for (let x = lead; x < rowBytes; x += 1) {
      out[outBase + 1 + x] = (packed[inBase + x]! - packed[inBase + x - bpp]!) & 0xff;
    }
  }
  return out;
};

const filterSubRgba = (rgba: Uint8Array, width: number, height: number): Uint8Array => {
  const rowBytes = width * 4;
  const stride = rowBytes + 1;
  const out = getFilterScratch(stride * height);
  if (IS_LITTLE_ENDIAN && (rgba.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height);
    for (let row = 0; row < height; row += 1) {
      const outBase = row * stride;
      const inBase = row * width;
      out[outBase] = 1;
      let prev = u32[inBase]!;
      out[outBase + 1] = prev & 0xff;
      out[outBase + 2] = (prev >>> 8) & 0xff;
      out[outBase + 3] = (prev >>> 16) & 0xff;
      out[outBase + 4] = prev >>> 24;
      let o = outBase + 5;
      for (let x = 1; x < width; x += 1, o += 4) {
        const cur = u32[inBase + x]!;
        const lo = ((cur & 0x00ff00ff) + 0x01000100 - (prev & 0x00ff00ff)) & 0x00ff00ff;
        const hi =
          (((cur >>> 8) & 0x00ff00ff) + 0x01000100 - ((prev >>> 8) & 0x00ff00ff)) & 0x00ff00ff;
        const d = lo | (hi << 8);
        out[o] = d & 0xff;
        out[o + 1] = (d >>> 8) & 0xff;
        out[o + 2] = (d >>> 16) & 0xff;
        out[o + 3] = d >>> 24;
        prev = cur;
      }
    }
    return out;
  }
  for (let row = 0; row < height; row += 1) {
    const outBase = row * stride;
    const inBase = row * rowBytes;
    out[outBase] = 1;
    out[outBase + 1] = rgba[inBase]!;
    out[outBase + 2] = rgba[inBase + 1]!;
    out[outBase + 3] = rgba[inBase + 2]!;
    out[outBase + 4] = rgba[inBase + 3]!;
    for (let x = 4; x < rowBytes; x += 4) {
      const i = inBase + x;
      const o = outBase + 1 + x;
      out[o] = (rgba[i]! - rgba[i - 4]!) & 0xff;
      out[o + 1] = (rgba[i + 1]! - rgba[i - 3]!) & 0xff;
      out[o + 2] = (rgba[i + 2]! - rgba[i - 2]!) & 0xff;
      out[o + 3] = (rgba[i + 3]! - rgba[i - 1]!) & 0xff;
    }
  }
  return out;
};

const filterSubRgbFromRgba = (rgba: Uint8Array, width: number, height: number): Uint8Array => {
  const rowBytes = width * 3;
  const stride = rowBytes + 1;
  const out = getFilterScratch(stride * height);
  for (let row = 0; row < height; row += 1) {
    const outBase = row * stride;
    let src = row * width * 4;
    out[outBase] = 1;
    let pr = rgba[src]!;
    let pg = rgba[src + 1]!;
    let pb = rgba[src + 2]!;
    out[outBase + 1] = pr;
    out[outBase + 2] = pg;
    out[outBase + 3] = pb;
    src += 4;
    for (let o = outBase + 4, end = outBase + stride; o < end; o += 3, src += 4) {
      const r = rgba[src]!;
      const g = rgba[src + 1]!;
      const b = rgba[src + 2]!;
      out[o] = (r - pr) & 0xff;
      out[o + 1] = (g - pg) & 0xff;
      out[o + 2] = (b - pb) & 0xff;
      pr = r;
      pg = g;
      pb = b;
    }
  }
  return out;
};

type PngBitDepth = 1 | 2 | 4 | 8;

/** One lossless scanline layout; `packed` holds unfiltered rows of `rowBytes`. */
interface PngLayout {
  readonly colorType: 2 | 3 | 6;
  readonly bitDepth: PngBitDepth;
  readonly packed: Uint8Array;
  readonly rowBytes: number;
  readonly filterBpp: number;
  readonly plte?: Uint8Array;
  readonly trns?: Uint8Array;
}

const rgbaKey = (rgba: Uint8Array, base: number): number =>
  ((rgba[base]! << 24) | (rgba[base + 1]! << 16) | (rgba[base + 2]! << 8) | rgba[base + 3]!) >>> 0;

const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const scanRgba = (
  rgba: Uint8Array,
  pixelCount: number,
): { readonly unique: number[] | null; readonly hasAlpha: boolean } => {
  const seen = new Set<number>();
  const colors: number[] = [];
  let hasAlpha = false;
  let p = 0;
  for (; p < pixelCount; p += 1) {
    const base = p * 4;
    if (rgba[base + 3]! !== 255) hasAlpha = true;
    const key = rgbaKey(rgba, base);
    if (seen.has(key)) continue;
    if (colors.length >= 256) break;
    seen.add(key);
    colors.push(key);
  }
  if (p === pixelCount) return { unique: colors, hasAlpha };
  if (!hasAlpha && IS_LITTLE_ENDIAN && (rgba.byteOffset & 3) === 0) {
    const u32 = new Uint32Array(rgba.buffer, rgba.byteOffset, pixelCount);
    for (; p < pixelCount; p += 1) {
      if (u32[p]! >>> 24 !== 255) {
        hasAlpha = true;
        break;
      }
    }
  } else {
    for (; p < pixelCount && !hasAlpha; p += 1) {
      if (rgba[p * 4 + 3]! !== 255) hasAlpha = true;
    }
  }
  return { unique: null, hasAlpha };
};

const buildIndexedLayouts = (
  rgba: Uint8Array,
  width: number,
  height: number,
  unique: number[] | null,
): PngLayout[] => {
  if (unique === null) return [];
  const pixelCount = width * height;
  const sorted = [...unique].sort(
    (a, b) => ((a & 0xff) < 255 ? 0 : 1) - ((b & 0xff) < 255 ? 0 : 1) || a - b,
  );
  const indexByKey = new Map<number, number>(sorted.map((key, idx) => [key, idx]));
  const plte = new Uint8Array(sorted.length * 3);
  let lastAlpha = -1;
  for (let i = 0; i < sorted.length; i += 1) {
    const key = sorted[i]!;
    plte[i * 3] = (key >>> 24) & 0xff;
    plte[i * 3 + 1] = (key >>> 16) & 0xff;
    plte[i * 3 + 2] = (key >>> 8) & 0xff;
    if ((key & 0xff) < 255) lastAlpha = i;
  }
  const trns =
    lastAlpha >= 0 ? Uint8Array.from(sorted.slice(0, lastAlpha + 1), (k) => k & 0xff) : undefined;
  const indices = new Uint8Array(pixelCount);
  for (let p = 0; p < pixelCount; p += 1) indices[p] = indexByKey.get(rgbaKey(rgba, p * 4))!;
  const size = sorted.length;
  const packedDepth: PngBitDepth = size <= 2 ? 1 : size <= 4 ? 2 : size <= 16 ? 4 : 8;
  const makeLayout = (bitDepth: PngBitDepth): PngLayout => {
    let packed = indices;
    let rowBytes = width;
    if (bitDepth !== 8) {
      rowBytes = Math.ceil((width * bitDepth) / 8);
      packed = new Uint8Array(rowBytes * height);
      const perByte = 8 / bitDepth;
      for (let row = 0; row < height; row += 1) {
        for (let x = 0; x < width; x += 1) {
          const shift = 8 - bitDepth * ((x % perByte) + 1);
          packed[row * rowBytes + Math.floor(x / perByte)]! |= indices[row * width + x]! << shift;
        }
      }
    }
    return {
      colorType: 3,
      bitDepth,
      packed,
      rowBytes,
      filterBpp: 1,
      plte,
      ...(trns ? { trns } : {}),
    };
  };
  // Filter-1 Sub operates byte-wise; 8-bit indices can deflate smaller than packed nibbles.
  return packedDepth < 8 ? [makeLayout(packedDepth), makeLayout(8)] : [makeLayout(packedDepth)];
};

const assemblePng = (width: number, height: number, layout: PngLayout, idat: Uint8Array) => {
  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = layout.bitDepth;
  ihdr[9] = layout.colorType;
  const chunksLen =
    12 +
    ihdr.length +
    (layout.plte ? 12 + layout.plte.length : 0) +
    (layout.trns ? 12 + layout.trns.length : 0) +
    12 +
    idat.length +
    12;
  const bytes = new Uint8Array(8 + chunksLen);
  const view = new DataView(bytes.buffer);
  bytes.set(PNG_SIG);
  let offset = writePngChunk(bytes, view, 8, 'IHDR', ihdr);
  if (layout.plte) offset = writePngChunk(bytes, view, offset, 'PLTE', layout.plte);
  if (layout.trns) offset = writePngChunk(bytes, view, offset, 'tRNS', layout.trns);
  offset = writePngChunk(bytes, view, offset, 'IDAT', idat);
  writePngChunk(bytes, view, offset, 'IEND', new Uint8Array(0));
  return bytes;
};

/** Every eligible lossless layout is encoded; the strictly smallest file wins and
 * ties keep the earlier layout in Indexed, RGB-24, RGBA-32 order. */
const encodePngRaw = (raster: CanonicalTextureRaster): Uint8Array => {
  const rgba = canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy();
  const { width, height } = raster;
  const { unique, hasAlpha } = scanRgba(rgba, width * height);
  const layouts = buildIndexedLayouts(rgba, width, height, unique);
  let best: Uint8Array | undefined;
  for (const layout of layouts) {
    const idat = zlibDeflateFixed(
      filterSubScanlines(layout.packed, layout.rowBytes, height, layout.filterBpp),
    );
    const bytes = assemblePng(width, height, layout, idat);
    if (best === undefined || bytes.length < best.length) best = bytes;
  }
  if (!hasAlpha) {
    const idat = zlibDeflateFixed(filterSubRgbFromRgba(rgba, width, height));
    const bytes = assemblePng(
      width,
      height,
      { colorType: 2, bitDepth: 8, packed: rgba, rowBytes: width * 3, filterBpp: 3 },
      idat,
    );
    if (best === undefined || bytes.length < best.length) best = bytes;
  }
  if (hasAlpha || width * height < 1024) {
    const idat = zlibDeflateFixed(filterSubRgba(rgba, width, height));
    const bytes = assemblePng(
      width,
      height,
      { colorType: 6, bitDepth: 8, packed: rgba, rowBytes: width * 4, filterBpp: 4 },
      idat,
    );
    if (best === undefined || bytes.length < best.length) best = bytes;
  }
  return best!;
};

interface CachedPngEntry {
  readonly bytes: Uint8Array;
  digest: string | undefined;
}

const pngCache = new WeakMap<CanonicalTextureRaster, CachedPngEntry>();

const encodeEntry = (
  raster: CanonicalTextureRaster,
  withDigest: boolean,
): { readonly bytes: Uint8Array; readonly cached: boolean; readonly digest?: string } => {
  const cacheable =
    raster !== null &&
    typeof raster === 'object' &&
    Object.isFrozen(raster) &&
    Number.isSafeInteger(raster.width) &&
    Number.isSafeInteger(raster.height) &&
    raster.width > 0 &&
    raster.height > 0 &&
    raster.rgba !== null &&
    typeof raster.rgba === 'object' &&
    isCanonicalByteView(raster.rgba) &&
    raster.rgba.length === raster.width * raster.height * 4;
  if (cacheable) {
    let entry = pngCache.get(raster);
    if (entry === undefined) {
      assertCanonicalTextureRaster(raster);
      entry = { bytes: encodePngRaw(raster), digest: undefined };
      pngCache.set(raster, entry);
    }
    if (withDigest && entry.digest === undefined) entry.digest = sha256ByteDigest(entry.bytes);
    return { bytes: entry.bytes, cached: true, ...(withDigest ? { digest: entry.digest } : {}) };
  }
  assertCanonicalTextureRaster(raster);
  const bytes = encodePngRaw(raster);
  return { bytes, cached: false, ...(withDigest ? { digest: sha256ByteDigest(bytes) } : {}) };
};

/** Emits a deterministic Filter-1 (Sub) DEFLATE PNG in the smallest lossless layout:
 * 1/2/4/8-bit indexed PLTE (+tRNS) for <=256 colors, RGB-24 when opaque, else RGBA-32. */
export const encodeCanonicalPng = (raster: CanonicalTextureRaster): Uint8Array => {
  const { bytes, cached } = encodeEntry(raster, false);
  return cached ? bytes.slice() : bytes;
};

/** Encode canonical PNG once and return non-aliasing bytes + SHA-256 digest. */
export const encodeCanonicalPngWithDigest = (
  raster: CanonicalTextureRaster,
): Readonly<{ readonly bytes: Uint8Array; readonly digest: string }> => {
  const { bytes, cached, digest } = encodeEntry(raster, true);
  return { bytes: cached ? bytes.slice() : bytes, digest: digest! };
};

/** Encode canonical PNG once and return byte length + SHA-256 digest without copying bytes. */
export const encodeCanonicalPngSummary = (
  raster: CanonicalTextureRaster,
): Readonly<{ readonly byteLength: number; readonly contentHash: string }> => {
  const { bytes, digest } = encodeEntry(raster, true);
  return { byteLength: bytes.length, contentHash: digest! };
};

type PbrPngErrorCode = 'png.header' | 'png.crc' | 'png.budget' | 'png.format' | 'png.corrupt';

/** Fail-closed error raised when decoding an authored PBR PNG texture map fails. */
export class PbrPngDecodeError extends Error {
  readonly code: PbrPngErrorCode;

  constructor(code: PbrPngErrorCode, message: string) {
    super(message);
    this.name = 'PbrPngDecodeError';
    this.code = code;
  }
}

export interface PbrPngDecodeLimits {
  readonly maxBytes?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly maxPixels?: number;
}

export interface DecodedPbrPng {
  readonly width: number;
  readonly height: number;
  readonly colorType: number;
  readonly bitDepth: number;
  readonly channels: 1 | 2 | 3 | 4;
  /** True when the PNG declares explicit sRGB or gamma (~1/2.2) metadata. */
  readonly hasSrgbTag: boolean;
  readonly rgba: Uint8Array;
}

export interface ParsedPngChunks {
  readonly width: number;
  readonly height: number;
  readonly colorType: number;
  readonly bitDepth: number;
  readonly hasSrgbTag: boolean;
  readonly plte: Uint8Array | null;
  readonly trns: Uint8Array | null;
  readonly idatParts: readonly Uint8Array[];
  readonly idatBytes: number;
}

interface ParsePngOptions {
  readonly checkCrc?: boolean;
  readonly requireIend?: boolean;
  readonly maxIdatChunks?: number;
  readonly maxIdatBytes?: number;
}

const checkPngSignature = (bytes: Uint8Array): void => {
  if (bytes.length < 33) {
    throw new PbrPngDecodeError('png.header', 'PNG buffer is too short.');
  }
  for (let i = 0; i < PNG_SIG.length; i += 1) {
    if (bytes[i] !== PNG_SIG[i]) {
      throw new PbrPngDecodeError('png.header', 'Invalid PNG signature.');
    }
  }
};

type MutablePngChunks = {
  -readonly [K in keyof ParsedPngChunks]: K extends 'idatParts' ? Uint8Array[] : ParsedPngChunks[K];
} & { seenIhdr: boolean };

const applyPngChunk = (
  state: MutablePngChunks,
  type: string,
  payload: Uint8Array,
  view: DataView,
  dataOffset: number,
  options: ParsePngOptions,
): void => {
  if (type === 'IHDR') {
    if (payload.length !== 13 || payload[10] !== 0 || payload[11] !== 0 || payload[12] !== 0) {
      throw new PbrPngDecodeError('png.format', 'Unsupported PNG IHDR encoding or interlace.');
    }
    state.width = view.getUint32(dataOffset);
    state.height = view.getUint32(dataOffset + 4);
    state.bitDepth = payload[8]!;
    state.colorType = payload[9]!;
    state.seenIhdr = true;
  } else if (type === 'sRGB') {
    state.hasSrgbTag = true;
  } else if (type === 'gAMA' && payload.length === 4) {
    const gamma = view.getUint32(dataOffset);
    if (gamma > 40000 && gamma < 50000) state.hasSrgbTag = true;
  } else if (type === 'PLTE') {
    state.plte = payload;
  } else if (type === 'tRNS') {
    state.trns = payload;
  } else if (type === 'IDAT') {
    const nextBytes = state.idatBytes + payload.length;
    const overChunks =
      options.maxIdatChunks !== undefined && state.idatParts.length >= options.maxIdatChunks;
    const overBytes = options.maxIdatBytes !== undefined && nextBytes > options.maxIdatBytes;
    if (overChunks || overBytes) {
      throw new PbrPngDecodeError('png.budget', 'PNG IDAT chunk or byte budget exceeded.');
    }
    state.idatParts.push(payload);
    state.idatBytes = nextBytes;
  }
};

export const parsePngChunks = (
  bytes: Uint8Array,
  options: ParsePngOptions = {},
): ParsedPngChunks => {
  checkPngSignature(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const state: MutablePngChunks = {
    width: 0,
    height: 0,
    colorType: -1,
    bitDepth: 0,
    seenIhdr: false,
    hasSrgbTag: false,
    plte: null,
    trns: null,
    idatParts: [],
    idatBytes: 0,
  };
  let seenIend = false;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const len = view.getUint32(offset);
    if (len > bytes.length - offset - 12) {
      throw new PbrPngDecodeError('png.corrupt', 'Truncated PNG chunk.');
    }
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const dataOffset = offset + 8;
    if (
      options.checkCrc &&
      crc32(bytes, offset + 4, dataOffset + len) !== view.getUint32(dataOffset + len)
    ) {
      throw new PbrPngDecodeError('png.crc', `PNG CRC mismatch in chunk ${type}.`);
    }
    offset += 12 + len;
    if (type === 'IEND') {
      seenIend = true;
      break;
    }
    applyPngChunk(
      state,
      type,
      bytes.subarray(dataOffset, dataOffset + len),
      view,
      dataOffset,
      options,
    );
  }
  if (!state.seenIhdr || (options.requireIend && !seenIend) || state.idatParts.length === 0) {
    throw new PbrPngDecodeError('png.corrupt', 'PNG missing required IHDR, IDAT, or IEND chunk.');
  }
  return state;
};

export const pngScanlineLayout = (
  colorType: number,
  bitDepth: number,
  width: number,
  allowGrayscale: boolean,
): { readonly rowBytes: number; readonly bpp: number; readonly channels: 1 | 2 | 3 | 4 } => {
  if (allowGrayscale && colorType === 0 && bitDepth === 8) {
    return { rowBytes: width, bpp: 1, channels: 1 };
  }
  if (allowGrayscale && colorType === 4 && bitDepth === 8) {
    return { rowBytes: width * 2, bpp: 2, channels: 2 };
  }
  if (colorType === 2 && bitDepth === 8) return { rowBytes: width * 3, bpp: 3, channels: 3 };
  if (colorType === 6 && bitDepth === 8) return { rowBytes: width * 4, bpp: 4, channels: 4 };
  if (colorType === 3 && (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8)) {
    return { rowBytes: Math.ceil((width * bitDepth) / 8), bpp: 1, channels: 3 };
  }
  throw new PbrPngDecodeError(
    'png.format',
    `Unsupported PNG colorType=${colorType} bitDepth=${bitDepth}; expected 8-bit gray/RGB/RGBA/indexed.`,
  );
};

const unfilterPngRow = (
  raw: Uint8Array,
  rowOffset: number,
  prev: Uint8Array | null,
  prevBase: number,
  out: Uint8Array,
  outBase: number,
  rowBytes: number,
  bpp: number,
): void => {
  const predict = pngPredictors[raw[rowOffset]!]!;
  const inBase = rowOffset + 1;
  for (let x = 0; x < rowBytes; x += 1) {
    const a = x >= bpp ? out[outBase + x - bpp]! : 0;
    const b = prev ? prev[prevBase + x]! : 0;
    const c = x >= bpp && prev ? prev[prevBase + x - bpp]! : 0;
    out[outBase + x] = (raw[inBase + x]! + predict(a, b, c)) & 0xff;
  }
};

const expandIndexedRow = (
  row: Uint8Array,
  rgba: Uint8Array,
  dstBase: number,
  parsed: ParsedPngChunks,
): void => {
  const { width, bitDepth, plte, trns } = parsed;
  const perByte = 8 / bitDepth;
  const mask = (1 << bitDepth) - 1;
  for (let x = 0; x < width; x += 1) {
    const idx = (row[Math.floor(x / perByte)]! >>> (8 - bitDepth * ((x % perByte) + 1))) & mask;
    const dst = dstBase + x * 4;
    const p = idx * 3;
    rgba[dst] = plte?.[p] ?? 0;
    rgba[dst + 1] = plte?.[p + 1] ?? 0;
    rgba[dst + 2] = plte?.[p + 2] ?? 0;
    rgba[dst + 3] = trns && idx < trns.length ? trns[idx]! : 255;
  }
};

const expandRgbRow = (
  row: Uint8Array,
  rgba: Uint8Array,
  dstBase: number,
  width: number,
  trns: Uint8Array | null,
): void => {
  const hasKey = trns !== null && trns.byteLength >= 6;
  const kr = hasKey ? trns[1]! : -1;
  const kg = hasKey ? trns[3]! : -1;
  const kb = hasKey ? trns[5]! : -1;
  for (let x = 0; x < width; x += 1) {
    const src = x * 3;
    const dst = dstBase + x * 4;
    const r = row[src]!;
    const g = row[src + 1]!;
    const b = row[src + 2]!;
    rgba[dst] = r;
    rgba[dst + 1] = g;
    rgba[dst + 2] = b;
    rgba[dst + 3] = hasKey && r === kr && g === kg && b === kb ? 0 : 255;
  }
};

const expandGrayRow = (
  row: Uint8Array,
  rgba: Uint8Array,
  dstBase: number,
  width: number,
  withAlpha: boolean,
): void => {
  const stride = withAlpha ? 2 : 1;
  for (let x = 0; x < width; x += 1) {
    const dst = dstBase + x * 4;
    const v = row[x * stride]!;
    rgba[dst] = v;
    rgba[dst + 1] = v;
    rgba[dst + 2] = v;
    rgba[dst + 3] = withAlpha ? row[x * stride + 1]! : 255;
  }
};

export const decodePngScanlinesToRgba = (
  raw: Uint8Array,
  parsed: ParsedPngChunks,
  rowBytes: number,
  bpp: number,
  colorKeyRgb: boolean,
): Uint8Array => {
  const { width, height, colorType } = parsed;
  const rgba = new Uint8Array(width * height * 4);
  const stride = rowBytes + 1;
  if (colorType === 6) {
    for (let y = 0; y < height; y += 1) {
      unfilterPngRow(
        raw,
        y * stride,
        y > 0 ? rgba : null,
        (y - 1) * rowBytes,
        rgba,
        y * rowBytes,
        rowBytes,
        bpp,
      );
    }
    return rgba;
  }
  let curr = new Uint8Array(rowBytes);
  let prev = height > 1 ? new Uint8Array(rowBytes) : null;
  for (let y = 0; y < height; y += 1) {
    unfilterPngRow(raw, y * stride, y > 0 ? prev : null, 0, curr, 0, rowBytes, bpp);
    const dstBase = y * width * 4;
    if (colorType === 2) expandRgbRow(curr, rgba, dstBase, width, colorKeyRgb ? parsed.trns : null);
    else if (colorType === 3) expandIndexedRow(curr, rgba, dstBase, parsed);
    else expandGrayRow(curr, rgba, dstBase, width, colorType === 4);
    if (prev) [prev, curr] = [curr, prev];
  }
  return rgba;
};

const assertPbrPngDimensions = (
  parsed: ParsedPngChunks,
  maxWidth: number,
  maxHeight: number,
  maxPixels: number,
): void => {
  const invalid =
    parsed.width <= 0 ||
    parsed.height <= 0 ||
    parsed.width > maxWidth ||
    parsed.height > maxHeight ||
    parsed.width * parsed.height > maxPixels;
  if (invalid) {
    throw new PbrPngDecodeError(
      'png.budget',
      `PNG dimensions ${parsed.width}x${parsed.height} exceed ${maxWidth}x${maxHeight} (${maxPixels} px) budget.`,
    );
  }
  if (parsed.colorType === 3 && parsed.plte === null) {
    throw new PbrPngDecodeError('png.corrupt', 'Indexed PNG missing PLTE chunk.');
  }
};

/** Decodes an authored PBR PNG map (8-bit gray/gray+alpha/RGB/RGBA/indexed) with CRC & budget checks. */
export const decodePbrPngMap = (
  bytes: Uint8Array,
  limits: PbrPngDecodeLimits = {},
): DecodedPbrPng => {
  const maxBytes = limits.maxBytes ?? 16 * 1024 * 1024;
  const maxWidth = limits.maxWidth ?? 1024;
  const maxHeight = limits.maxHeight ?? 1024;
  const maxPixels = limits.maxPixels ?? maxWidth * maxHeight;
  if (bytes.byteLength > maxBytes) {
    throw new PbrPngDecodeError(
      'png.budget',
      `PNG exceeds ${maxBytes} byte budget (${bytes.byteLength} bytes).`,
    );
  }
  const parsed = parsePngChunks(bytes, { checkCrc: true, requireIend: true });
  assertPbrPngDimensions(parsed, maxWidth, maxHeight, maxPixels);
  const { rowBytes, bpp, channels } = pngScanlineLayout(
    parsed.colorType,
    parsed.bitDepth,
    parsed.width,
    true,
  );
  const stride = rowBytes + 1;
  const raw = inflatePngScanlines(parsed.idatParts, stride * parsed.height, stride, {
    validateHeader: true,
    preallocate: true,
    onError: (kind, message) =>
      new PbrPngDecodeError(kind === 'budget' ? 'png.budget' : 'png.corrupt', message),
  });
  return {
    width: parsed.width,
    height: parsed.height,
    colorType: parsed.colorType,
    bitDepth: parsed.bitDepth,
    channels,
    hasSrgbTag: parsed.hasSrgbTag,
    rgba: decodePngScanlinesToRgba(raw, parsed, rowBytes, bpp, false),
  };
};
