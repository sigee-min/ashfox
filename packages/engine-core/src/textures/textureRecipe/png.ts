import { crc32 } from '@ashfox/internal-contracts';
import { sha256ByteDigest } from '../../provenance/digest';
import { zlibDeflateFixed } from './pngDeflate';
import {
  assertCanonicalTextureRaster,
  canonicalRgbaBackingBuffer,
  isCanonicalByteView,
  type CanonicalTextureRaster,
} from './raster';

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
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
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

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10] as const;

const PNG_LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const PNG_LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const PNG_DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const PNG_DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const PNG_CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

interface PngHuff {
  readonly maxBits: number;
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
}

interface PngBitReader {
  readonly parts: readonly Uint8Array[];
  partIdx: number;
  partPos: number;
  bitBuf: number;
  bitCount: number;
}

const makeHuff = (lengths: Uint8Array): PngHuff => {
  let maxBits = 0;
  for (const l of lengths) if (l > maxBits) maxBits = l;
  const counts = new Uint16Array(maxBits + 1);
  for (const l of lengths) if (l > 0) counts[l]! += 1;
  const offsets = new Uint16Array(maxBits + 1);
  for (let b = 1; b < maxBits; b += 1) offsets[b + 1] = offsets[b]! + counts[b]!;
  const symbols = new Uint16Array(lengths.length);
  for (let s = 0; s < lengths.length; s += 1) {
    const l = lengths[s]!;
    if (l > 0) symbols[offsets[l]!++] = s;
  }
  return { maxBits, counts, symbols };
};

const PBR_FIXED_LIT = (() => {
  const lens = new Uint8Array(288);
  lens.fill(8, 0, 144);
  lens.fill(9, 144, 256);
  lens.fill(7, 256, 280);
  lens.fill(8, 280, 288);
  return makeHuff(lens);
})();

const PBR_FIXED_DIST = makeHuff(new Uint8Array(32).fill(5));

const nextByte = (r: PngBitReader): number => {
  while (r.partIdx < r.parts.length) {
    const part = r.parts[r.partIdx]!;
    if (r.partPos < part.length) return part[r.partPos++]!;
    r.partIdx += 1;
    r.partPos = 0;
  }
  throw new PbrPngDecodeError('png.corrupt', 'Unexpected end of PNG DEFLATE stream.');
};

const nextBits = (r: PngBitReader, n: number): number => {
  let out = 0;
  for (let i = 0; i < n; i += 1) {
    if (r.bitCount === 0) {
      r.bitBuf = nextByte(r);
      r.bitCount = 8;
    }
    out |= (r.bitBuf & 1) << i;
    r.bitBuf >>>= 1;
    r.bitCount -= 1;
  }
  return out;
};

const readHuffSym = (r: PngBitReader, h: PngHuff): number => {
  let code = 0;
  let first = 0;
  let idx = 0;
  for (let len = 1; len <= h.maxBits; len += 1) {
    code |= nextBits(r, 1);
    const count = h.counts[len]!;
    if (code - count < first) return h.symbols[idx + (code - first)]!;
    idx += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  throw new PbrPngDecodeError('png.corrupt', 'Invalid PNG DEFLATE Huffman symbol.');
};

const readDynHuff = (r: PngBitReader): { readonly lit: PngHuff; readonly dist: PngHuff } => {
  const hlit = nextBits(r, 5) + 257;
  const hdist = nextBits(r, 5) + 1;
  const hclen = nextBits(r, 4) + 4;
  const cl = new Uint8Array(19);
  for (let i = 0; i < hclen; i += 1) cl[PNG_CL_ORDER[i]!] = nextBits(r, 3);
  const tree = makeHuff(cl);
  const lens = new Uint8Array(hlit + hdist);
  let i = 0;
  while (i < lens.length) {
    const sym = readHuffSym(r, tree);
    if (sym < 16) {
      lens[i++] = sym;
      continue;
    }
    const rep =
      sym === 16 ? 3 + nextBits(r, 2) : sym === 17 ? 3 + nextBits(r, 3) : 11 + nextBits(r, 7);
    if (sym === 16 && i === 0) {
      throw new PbrPngDecodeError('png.corrupt', 'Invalid PNG DEFLATE repeat code.');
    }
    lens.fill(sym === 16 ? lens[i - 1]! : 0, i, Math.min(lens.length, i + rep));
    i += rep;
  }
  return { lit: makeHuff(lens.subarray(0, hlit)), dist: makeHuff(lens.subarray(hlit)) };
};

const inflateStored = (r: PngBitReader, out: Uint8Array, pos: number, limit: number): number => {
  r.bitBuf = 0;
  r.bitCount = 0;
  const len = nextByte(r) | (nextByte(r) << 8);
  const nlen = nextByte(r) | (nextByte(r) << 8);
  if ((len ^ nlen) !== 0xffff || pos + len > limit) {
    throw new PbrPngDecodeError('png.corrupt', 'Corrupted PNG DEFLATE stored block.');
  }
  for (let i = 0; i < len; i += 1) out[pos++] = nextByte(r);
  return pos;
};

const inflateBackRef = (
  r: PngBitReader,
  dist: PngHuff,
  sym: number,
  out: Uint8Array,
  pos: number,
  limit: number,
): number => {
  const lenIdx = sym - 257;
  if (lenIdx < 0 || lenIdx >= PNG_LEN_BASE.length) {
    throw new PbrPngDecodeError('png.corrupt', 'Invalid PNG DEFLATE length code.');
  }
  const length = PNG_LEN_BASE[lenIdx]! + nextBits(r, PNG_LEN_EXTRA[lenIdx]!);
  const dSym = readHuffSym(r, dist);
  if (dSym >= PNG_DIST_BASE.length) {
    throw new PbrPngDecodeError('png.corrupt', 'Invalid PNG DEFLATE distance code.');
  }
  const distance = PNG_DIST_BASE[dSym]! + nextBits(r, PNG_DIST_EXTRA[dSym]!);
  if (distance <= 0 || distance > pos || pos + length > limit) {
    throw new PbrPngDecodeError('png.corrupt', 'Invalid PNG DEFLATE back-reference.');
  }
  for (let k = 0; k < length; k += 1) out[pos] = out[pos++ - distance]!;
  return pos;
};

const inflateBlock = (
  r: PngBitReader,
  btype: number,
  out: Uint8Array,
  pos: number,
  limit: number,
): number => {
  if (btype === 0) return inflateStored(r, out, pos, limit);
  if (btype !== 1 && btype !== 2) {
    throw new PbrPngDecodeError('png.corrupt', 'Unsupported PNG DEFLATE block type.');
  }
  const { lit, dist } = btype === 1 ? { lit: PBR_FIXED_LIT, dist: PBR_FIXED_DIST } : readDynHuff(r);
  while (true) {
    const sym = readHuffSym(r, lit);
    if (sym === 256) return pos;
    if (sym < 256) {
      if (pos >= limit) {
        throw new PbrPngDecodeError('png.budget', 'PNG DEFLATE output exceeds expected size.');
      }
      out[pos++] = sym;
      continue;
    }
    pos = inflateBackRef(r, dist, sym, out, pos, limit);
  }
};

const inflatePngIdat = (parts: readonly Uint8Array[], expectedBytes: number): Uint8Array => {
  const reader: PngBitReader = { parts, partIdx: 0, partPos: 0, bitBuf: 0, bitCount: 0 };
  const cmf = nextByte(reader);
  const flg = nextByte(reader);
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) + flg) % 31 !== 0 || (flg & 0x20) !== 0) {
    throw new PbrPngDecodeError('png.corrupt', 'Invalid PNG zlib stream header.');
  }
  const out = new Uint8Array(expectedBytes);
  let pos = 0;
  let final = 0;
  while (final === 0) {
    final = nextBits(reader, 1);
    pos = inflateBlock(reader, nextBits(reader, 2), out, pos, expectedBytes);
  }
  if (pos !== expectedBytes) {
    throw new PbrPngDecodeError('png.corrupt', 'PNG scanline byte count mismatch.');
  }
  return out;
};

interface ParsedPbrChunks {
  readonly width: number;
  readonly height: number;
  readonly colorType: number;
  readonly bitDepth: number;
  readonly hasSrgbTag: boolean;
  readonly plte: Uint8Array | null;
  readonly trns: Uint8Array | null;
  readonly idatParts: readonly Uint8Array[];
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

const parsePbrPngChunks = (bytes: Uint8Array): ParsedPbrChunks => {
  checkPngSignature(bytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colorType = -1;
  let bitDepth = 0;
  let seenIhdr = false;
  let seenIend = false;
  let hasSrgbTag = false;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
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
    const expectedCrc = view.getUint32(offset + 8 + len);
    const actualCrc = crc32(bytes, offset + 4, offset + 8 + len);
    if (actualCrc !== expectedCrc) {
      throw new PbrPngDecodeError('png.crc', `PNG CRC mismatch in chunk ${type}.`);
    }
    const payload = bytes.subarray(offset + 8, offset + 8 + len);
    offset += 12 + len;
    if (type === 'IHDR') {
      if (len !== 13 || payload[10] !== 0 || payload[11] !== 0 || payload[12] !== 0) {
        throw new PbrPngDecodeError('png.format', 'Unsupported PNG IHDR encoding or interlace.');
      }
      width = view.getUint32(8 + 8);
      height = view.getUint32(8 + 12);
      bitDepth = payload[8]!;
      colorType = payload[9]!;
      seenIhdr = true;
    } else if (type === 'sRGB') {
      hasSrgbTag = true;
    } else if (type === 'gAMA' && len === 4) {
      const gamma = view.getUint32(offset - 8);
      if (gamma > 40000 && gamma < 50000) hasSrgbTag = true;
    } else if (type === 'PLTE') {
      plte = payload;
    } else if (type === 'tRNS') {
      trns = payload;
    } else if (type === 'IDAT') {
      idatParts.push(payload);
    } else if (type === 'IEND') {
      seenIend = true;
      break;
    }
  }
  if (!seenIhdr || !seenIend || idatParts.length === 0) {
    throw new PbrPngDecodeError('png.corrupt', 'PNG missing required IHDR, IDAT, or IEND chunk.');
  }
  return { width, height, colorType, bitDepth, hasSrgbTag, plte, trns, idatParts };
};

const pbrScanlineLayout = (
  colorType: number,
  bitDepth: number,
  width: number,
): { readonly rowBytes: number; readonly bpp: number; readonly channels: 1 | 2 | 3 | 4 } => {
  if (colorType === 0 && bitDepth === 8) return { rowBytes: width, bpp: 1, channels: 1 };
  if (colorType === 4 && bitDepth === 8) return { rowBytes: width * 2, bpp: 2, channels: 2 };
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

const paethPred = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

const expandPbrRow = (
  row: Uint8Array,
  rgba: Uint8Array,
  dstBase: number,
  parsed: ParsedPbrChunks,
): void => {
  const { width, colorType, bitDepth, plte, trns } = parsed;
  for (let x = 0; x < width; x += 1) {
    const dst = dstBase + x * 4;
    if (colorType === 0) {
      const v = row[x]!;
      rgba[dst] = v;
      rgba[dst + 1] = v;
      rgba[dst + 2] = v;
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      const v = row[x * 2]!;
      rgba[dst] = v;
      rgba[dst + 1] = v;
      rgba[dst + 2] = v;
      rgba[dst + 3] = row[x * 2 + 1]!;
    } else if (colorType === 2) {
      rgba[dst] = row[x * 3]!;
      rgba[dst + 1] = row[x * 3 + 1]!;
      rgba[dst + 2] = row[x * 3 + 2]!;
      rgba[dst + 3] = 255;
    } else if (colorType === 6) {
      rgba[dst] = row[x * 4]!;
      rgba[dst + 1] = row[x * 4 + 1]!;
      rgba[dst + 2] = row[x * 4 + 2]!;
      rgba[dst + 3] = row[x * 4 + 3]!;
    } else {
      const perByte = 8 / bitDepth;
      const mask = (1 << bitDepth) - 1;
      const idx = (row[Math.floor(x / perByte)]! >>> (8 - bitDepth * ((x % perByte) + 1))) & mask;
      const p = idx * 3;
      rgba[dst] = plte?.[p] ?? 0;
      rgba[dst + 1] = plte?.[p + 1] ?? 0;
      rgba[dst + 2] = plte?.[p + 2] ?? 0;
      rgba[dst + 3] = trns && idx < trns.length ? trns[idx]! : 255;
    }
  }
};

const filterBytePred = (filter: number, a: number, b: number, c: number): number => {
  if (filter === 1) return a;
  if (filter === 2) return b;
  if (filter === 3) return (a + b) >> 1;
  if (filter === 4) return paethPred(a, b, c);
  return 0;
};

const unfilterPbrRow = (
  raw: Uint8Array,
  base: number,
  rowBytes: number,
  bpp: number,
  hasPrev: boolean,
  curr: Uint8Array,
  prev: Uint8Array,
): void => {
  const filter = raw[base]!;
  if (filter > 4) {
    throw new PbrPngDecodeError('png.corrupt', `Invalid PNG filter byte ${filter}.`);
  }
  for (let x = 0; x < rowBytes; x += 1) {
    const a = x >= bpp ? curr[x - bpp]! : 0;
    const b = hasPrev ? prev[x]! : 0;
    const c = x >= bpp && hasPrev ? prev[x - bpp]! : 0;
    curr[x] = (raw[base + 1 + x]! + filterBytePred(filter, a, b, c)) & 0xff;
  }
};

const assertPbrPngDimensions = (
  parsed: ParsedPbrChunks,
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
  const parsed = parsePbrPngChunks(bytes);
  assertPbrPngDimensions(parsed, maxWidth, maxHeight, maxPixels);
  const { rowBytes, bpp, channels } = pbrScanlineLayout(
    parsed.colorType,
    parsed.bitDepth,
    parsed.width,
  );
  const raw = inflatePngIdat(parsed.idatParts, (rowBytes + 1) * parsed.height);
  const rgba = new Uint8Array(parsed.width * parsed.height * 4);
  let curr = new Uint8Array(rowBytes);
  let prev = new Uint8Array(rowBytes);
  const stride = rowBytes + 1;
  for (let y = 0; y < parsed.height; y += 1) {
    unfilterPbrRow(raw, y * stride, rowBytes, bpp, y > 0, curr, prev);
    expandPbrRow(curr, rgba, y * parsed.width * 4, parsed);
    [prev, curr] = [curr, prev];
  }
  return {
    width: parsed.width,
    height: parsed.height,
    colorType: parsed.colorType,
    bitDepth: parsed.bitDepth,
    channels,
    hasSrgbTag: parsed.hasSrgbTag,
    rgba,
  };
};
