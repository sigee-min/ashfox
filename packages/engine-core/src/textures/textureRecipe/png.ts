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

const filterSubScanlines = (
  packed: Uint8Array,
  rowBytes: number,
  height: number,
  bpp: number,
): Uint8Array => {
  const stride = rowBytes + 1;
  const out = new Uint8Array(stride * height);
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

type PngColorType = 2 | 3 | 6;
type PngBitDepth = 1 | 2 | 4 | 8;

interface IndexedPalette {
  readonly indices: Uint8Array;
  readonly plte: Uint8Array;
  readonly trns?: Uint8Array;
}

/** One lossless scanline layout; `packed` holds unfiltered rows of `rowBytes`. */
interface PngLayout {
  readonly colorType: PngColorType;
  readonly bitDepth: PngBitDepth;
  readonly packed: Uint8Array;
  readonly rowBytes: number;
  readonly filterBpp: number;
  readonly plte?: Uint8Array;
  readonly trns?: Uint8Array;
}

const rgbaKey = (rgba: Uint8Array, base: number): number =>
  ((rgba[base]! << 24) | (rgba[base + 1]! << 16) | (rgba[base + 2]! << 8) | rgba[base + 3]!) >>> 0;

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
  for (; p < pixelCount && !hasAlpha; p += 1) {
    if (rgba[p * 4 + 3]! !== 255) hasAlpha = true;
  }
  return { unique: null, hasAlpha };
};

const buildIndexedPalette = (
  rgba: Uint8Array,
  pixelCount: number,
  unique: number[],
): IndexedPalette => {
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
  return { indices, plte, ...(trns ? { trns } : {}) };
};

const paletteBitDepth = (paletteSize: number): PngBitDepth =>
  paletteSize <= 2 ? 1 : paletteSize <= 4 ? 2 : paletteSize <= 16 ? 4 : 8;

/** Packs palette indices MSB-first; each row starts on a byte boundary with zero padding. */
const packIndices = (
  indices: Uint8Array,
  width: number,
  height: number,
  bitDepth: PngBitDepth,
): { readonly packed: Uint8Array; readonly rowBytes: number } => {
  if (bitDepth === 8) return { packed: indices, rowBytes: width };
  const rowBytes = Math.ceil((width * bitDepth) / 8);
  const packed = new Uint8Array(rowBytes * height);
  const perByte = 8 / bitDepth;
  for (let row = 0; row < height; row += 1) {
    for (let x = 0; x < width; x += 1) {
      const shift = 8 - bitDepth * ((x % perByte) + 1);
      packed[row * rowBytes + Math.floor(x / perByte)]! |= indices[row * width + x]! << shift;
    }
  }
  return { packed, rowBytes };
};

const makeIndexedLayout = (
  palette: IndexedPalette,
  width: number,
  height: number,
  bitDepth: PngBitDepth,
): PngLayout => {
  const { packed, rowBytes } = packIndices(palette.indices, width, height, bitDepth);
  return {
    colorType: 3,
    bitDepth,
    packed,
    rowBytes,
    filterBpp: 1,
    plte: palette.plte,
    ...(palette.trns ? { trns: palette.trns } : {}),
  };
};

const indexedLayouts = (
  rgba: Uint8Array,
  width: number,
  height: number,
  unique: number[] | null,
): PngLayout[] => {
  if (unique === null) return [];
  const palette = buildIndexedPalette(rgba, width * height, unique);
  const packedDepth = paletteBitDepth(palette.plte.length / 3);
  const layouts = [makeIndexedLayout(palette, width, height, packedDepth)];
  // Filter-1 Sub operates byte-wise; 8-bit indices can deflate smaller than packed nibbles.
  if (packedDepth < 8) layouts.push(makeIndexedLayout(palette, width, height, 8));
  return layouts;
};

const rgbLayout = (rgba: Uint8Array, width: number, height: number): PngLayout => {
  const pixelCount = width * height;
  const packed = new Uint8Array(pixelCount * 3);
  for (let src = 0, dst = 0; dst < packed.length; src += 4, dst += 3) {
    packed[dst] = rgba[src]!;
    packed[dst + 1] = rgba[src + 1]!;
    packed[dst + 2] = rgba[src + 2]!;
  }
  return { colorType: 2, bitDepth: 8, packed, rowBytes: width * 3, filterBpp: 3 };
};

const rgbaLayout = (rgba: Uint8Array, width: number): PngLayout => ({
  colorType: 6,
  bitDepth: 8,
  packed: rgba,
  rowBytes: width * 4,
  filterBpp: 4,
});

interface CachedPngEntry {
  readonly bytes: Uint8Array;
  digest: string | undefined;
}

const pngCache = new WeakMap<CanonicalTextureRaster, CachedPngEntry>();

const isCacheableCanonicalRaster = (raster: CanonicalTextureRaster): boolean =>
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

const buildIhdrPayload = (
  width: number,
  height: number,
  colorType: PngColorType,
  bitDepth: PngBitDepth,
): Uint8Array => {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  return ihdr;
};

const assemblePng = (width: number, height: number, layout: PngLayout, idat: Uint8Array) => {
  const ihdr = buildIhdrPayload(width, height, layout.colorType, layout.bitDepth);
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
  const indexed = indexedLayouts(rgba, width, height, unique);
  const rgb = hasAlpha ? null : rgbLayout(rgba, width, height);
  const layouts = [
    ...indexed,
    ...(rgb ? [rgb] : []),
    ...(!rgb || width * height < 1024 ? [rgbaLayout(rgba, width)] : []),
  ];
  let best: Uint8Array | undefined;
  for (const layout of layouts) {
    const idat = zlibDeflateFixed(
      filterSubScanlines(layout.packed, layout.rowBytes, height, layout.filterBpp),
    );
    const bytes = assemblePng(width, height, layout, idat);
    if (best === undefined || bytes.length < best.length) best = bytes;
  }
  return best!;
};

const getOrEncodeCachedPng = (raster: CanonicalTextureRaster): CachedPngEntry => {
  let entry = pngCache.get(raster);
  if (entry === undefined) {
    assertCanonicalTextureRaster(raster);
    entry = { bytes: encodePngRaw(raster), digest: undefined };
    pngCache.set(raster, entry);
  }
  return entry;
};

/** Emits a deterministic Filter-1 (Sub) DEFLATE PNG in the smallest lossless layout:
 * 1/2/4/8-bit indexed PLTE (+tRNS) for <=256 colors, RGB-24 when opaque, else RGBA-32. */
export const encodeCanonicalPng = (raster: CanonicalTextureRaster): Uint8Array => {
  if (isCacheableCanonicalRaster(raster)) {
    return getOrEncodeCachedPng(raster).bytes.slice();
  }
  assertCanonicalTextureRaster(raster);
  return encodePngRaw(raster);
};

/** Encode canonical PNG once and return non-aliasing bytes + SHA-256 digest. */
export const encodeCanonicalPngWithDigest = (
  raster: CanonicalTextureRaster,
): Readonly<{ readonly bytes: Uint8Array; readonly digest: string }> => {
  if (isCacheableCanonicalRaster(raster)) {
    const entry = getOrEncodeCachedPng(raster);
    if (entry.digest === undefined) entry.digest = sha256ByteDigest(entry.bytes);
    return { bytes: entry.bytes.slice(), digest: entry.digest };
  }
  assertCanonicalTextureRaster(raster);
  const bytes = encodePngRaw(raster);
  return { bytes, digest: sha256ByteDigest(bytes) };
};

/** Encode canonical PNG once and return byte length + SHA-256 digest without copying bytes. */
export const encodeCanonicalPngSummary = (
  raster: CanonicalTextureRaster,
): Readonly<{ readonly byteLength: number; readonly contentHash: string }> => {
  if (isCacheableCanonicalRaster(raster)) {
    const entry = getOrEncodeCachedPng(raster);
    if (entry.digest === undefined) entry.digest = sha256ByteDigest(entry.bytes);
    return { byteLength: entry.bytes.length, contentHash: entry.digest };
  }
  assertCanonicalTextureRaster(raster);
  const bytes = encodePngRaw(raster);
  return { byteLength: bytes.length, contentHash: sha256ByteDigest(bytes) };
};

export const canonicalRgbaDigest = (raster: CanonicalTextureRaster): string => {
  assertCanonicalTextureRaster(raster);
  return sha256ByteDigest(canonicalRgbaBackingBuffer(raster.rgba) ?? raster.rgba.copy());
};
