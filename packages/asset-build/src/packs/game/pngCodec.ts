import { encodeCanonicalPng, type CanonicalRgbaBytes } from '@ashfox/engine-core';
import { unzlibSync } from 'fflate';

export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

interface PngChunks {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
  readonly idat: Uint8Array;
  readonly plte?: Uint8Array;
  readonly trns?: Uint8Array;
}

const PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10];

const hasPngSignature = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 33 && PNG_SIG.every((b, idx) => bytes[idx] === b);

const readChunkType = (bytes: Uint8Array, offset: number): string =>
  String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);

const concatChunks = (parts: readonly Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
};

const isSupportedFormat = (colorType: number, bitDepth: number): boolean => {
  if (colorType === 3) return [1, 2, 4, 8].includes(bitDepth);
  if (colorType === 0) return [1, 2, 4, 8].includes(bitDepth);
  return bitDepth === 8 && [2, 4, 6].includes(colorType);
};

const parseIhdr = (
  data: Uint8Array,
): {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: number;
  readonly colorType: number;
} => {
  if (data.byteLength !== 13) throw new Error('Invalid PNG IHDR length');
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const width = view.getUint32(0);
  const height = view.getUint32(4);
  const bitDepth = data[8]!;
  const colorType = data[9]!;
  const interlace = data[12]!;
  if (width <= 0 || height <= 0 || interlace !== 0 || !isSupportedFormat(colorType, bitDepth)) {
    throw new Error(`Unsupported PNG format (colorType=${colorType}, bitDepth=${bitDepth})`);
  }
  return { width, height, bitDepth, colorType };
};

const parsePngChunks = (bytes: Uint8Array): PngChunks => {
  if (!hasPngSignature(bytes)) throw new Error('Invalid PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let ihdr: {
    readonly width: number;
    readonly height: number;
    readonly bitDepth: number;
    readonly colorType: number;
  } | null = null;
  let plte: Uint8Array | undefined;
  let trns: Uint8Array | undefined;
  const idatParts: Uint8Array[] = [];
  while (offset + 12 <= bytes.byteLength) {
    const len = view.getUint32(offset);
    const type = readChunkType(bytes, offset + 4);
    const end = offset + 8 + len;
    if (end + 4 > bytes.byteLength) throw new Error('Truncated PNG chunk');
    const data = bytes.subarray(offset + 8, end);
    if (type === 'IHDR') ihdr = parseIhdr(data);
    else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idatParts.push(data);
    else if (type === 'IEND') break;
    offset = end + 4;
  }
  if (!ihdr || idatParts.length === 0) throw new Error('Missing PNG IHDR or IDAT');
  return { ...ihdr, idat: concatChunks(idatParts), plte, trns };
};

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
};

const unfilterByte = (
  filter: number,
  rawByte: number,
  left: number,
  up: number,
  upLeft: number,
): number => {
  if (filter === 0) return rawByte;
  if (filter === 1) return (rawByte + left) & 0xff;
  if (filter === 2) return (rawByte + up) & 0xff;
  if (filter === 3) return (rawByte + ((left + up) >>> 1)) & 0xff;
  if (filter === 4) return (rawByte + paeth(left, up, upLeft)) & 0xff;
  throw new Error(`Unsupported PNG scanline filter ${filter}`);
};

const unfilterScanlines = (
  raw: Uint8Array,
  rowBytes: number,
  height: number,
  bpp: number,
): Uint8Array => {
  if (raw.byteLength < (rowBytes + 1) * height) throw new Error('Truncated PNG scanlines');
  const out = new Uint8Array(rowBytes * height);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (rowBytes + 1)]!;
    const srcBase = y * (rowBytes + 1) + 1;
    const dstBase = y * rowBytes;
    const prevBase = (y - 1) * rowBytes;
    for (let x = 0; x < rowBytes; x += 1) {
      const left = x >= bpp ? out[dstBase + x - bpp]! : 0;
      const up = y > 0 ? out[prevBase + x]! : 0;
      const upLeft = y > 0 && x >= bpp ? out[prevBase + x - bpp]! : 0;
      out[dstBase + x] = unfilterByte(filter, raw[srcBase + x]!, left, up, upLeft);
    }
  }
  return out;
};

const channelsForColorType = (colorType: number): number => {
  if (colorType === 6) return 4;
  if (colorType === 2) return 3;
  if (colorType === 4) return 2;
  return 1;
};

const unpackSubByteSamples = (
  unfiltered: Uint8Array,
  width: number,
  height: number,
  bitDepth: number,
): Uint8Array => {
  if (bitDepth === 8) return unfiltered;
  const rowBytes = Math.ceil((width * bitDepth) / 8);
  const perByte = 8 / bitDepth;
  const mask = (1 << bitDepth) - 1;
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * rowBytes;
    const dstOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const shift = 8 - bitDepth * ((x % perByte) + 1);
      out[dstOff + x] = (unfiltered[rowOff + Math.floor(x / perByte)]! >> shift) & mask;
    }
  }
  return out;
};

const rgbColorKeyAlpha = (r: number, g: number, b: number, trns?: Uint8Array): number =>
  trns && trns.byteLength >= 6 && r === trns[1] && g === trns[3] && b === trns[5] ? 0 : 255;

const rgbToRgba = (unfiltered: Uint8Array, total: number, trns?: Uint8Array): Uint8Array => {
  const rgba = new Uint8Array(total * 4);
  for (let i = 0; i < total; i += 1) {
    const r = unfiltered[i * 3]!;
    const g = unfiltered[i * 3 + 1]!;
    const b = unfiltered[i * 3 + 2]!;
    rgba[i * 4] = r;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = b;
    rgba[i * 4 + 3] = rgbColorKeyAlpha(r, g, b, trns);
  }
  return rgba;
};

const paletteToRgba = (
  indices: Uint8Array,
  total: number,
  plte: Uint8Array,
  trns?: Uint8Array,
): Uint8Array => {
  const rgba = new Uint8Array(total * 4);
  for (let i = 0; i < total; i += 1) {
    const idx = indices[i]!;
    rgba[i * 4] = plte[idx * 3] ?? 0;
    rgba[i * 4 + 1] = plte[idx * 3 + 1] ?? 0;
    rgba[i * 4 + 2] = plte[idx * 3 + 2] ?? 0;
    rgba[i * 4 + 3] = trns && idx < trns.length ? trns[idx]! : 255;
  }
  return rgba;
};

const grayKeyAlpha = (raw: number, trns?: Uint8Array): number =>
  trns && trns.byteLength >= 2 && raw === trns[1] ? 0 : 255;

const grayToRgba = (
  samples: Uint8Array,
  total: number,
  bitDepth: number,
  hasAlpha: boolean,
  trns?: Uint8Array,
): Uint8Array => {
  const rgba = new Uint8Array(total * 4);
  const stride = hasAlpha ? 2 : 1;
  const maxVal = (1 << bitDepth) - 1;
  for (let i = 0; i < total; i += 1) {
    const raw = samples[i * stride]!;
    const g = bitDepth === 8 ? raw : Math.round((raw * 255) / maxVal);
    rgba[i * 4] = g;
    rgba[i * 4 + 1] = g;
    rgba[i * 4 + 2] = g;
    rgba[i * 4 + 3] = hasAlpha ? samples[i * 2 + 1]! : grayKeyAlpha(raw, trns);
  }
  return rgba;
};

const convertToRgba8 = (unfiltered: Uint8Array, chunks: PngChunks): Uint8Array => {
  const total = chunks.width * chunks.height;
  if (chunks.colorType === 6) return unfiltered;
  if (chunks.colorType === 2) return rgbToRgba(unfiltered, total, chunks.trns);
  if (chunks.colorType === 3 && chunks.plte) {
    const indices = unpackSubByteSamples(unfiltered, chunks.width, chunks.height, chunks.bitDepth);
    return paletteToRgba(indices, total, chunks.plte, chunks.trns);
  }
  if (chunks.colorType === 0 || chunks.colorType === 4) {
    const samples =
      chunks.colorType === 0
        ? unpackSubByteSamples(unfiltered, chunks.width, chunks.height, chunks.bitDepth)
        : unfiltered;
    return grayToRgba(samples, total, chunks.bitDepth, chunks.colorType === 4, chunks.trns);
  }
  throw new Error('Missing PLTE chunk for indexed PNG');
};

/** Decode a 1/2/4/8-bit non-interlaced PNG buffer into dense RGBA8 pixels. */
export const decodePngRgba = (bytes: Uint8Array): DecodedPng => {
  const chunks = parsePngChunks(bytes);
  const channels = channelsForColorType(chunks.colorType);
  const rowBytes = Math.ceil((chunks.width * chunks.bitDepth * channels) / 8);
  const bpp = Math.max(1, Math.ceil((chunks.bitDepth * channels) / 8));
  const raw = unzlibSync(chunks.idat);
  const unfiltered = unfilterScanlines(raw, rowBytes, chunks.height, bpp);
  const rgba = convertToRgba8(unfiltered, chunks);
  return { width: chunks.width, height: chunks.height, rgba };
};

const toCanonicalRgbaView = (rgba: Uint8Array): CanonicalRgbaBytes => {
  const copy = new Uint8Array(rgba);
  const view: CanonicalRgbaBytes = {
    get length(): number {
      return copy.length;
    },
    at(index: number): number | undefined {
      return Number.isSafeInteger(index) && index >= 0 && index < copy.length
        ? copy[index]
        : undefined;
    },
    copy(): Uint8Array {
      return new Uint8Array(copy);
    },
    *[Symbol.iterator](): Iterator<number> {
      for (let i = 0; i < copy.length; i += 1) yield copy[i]!;
    },
  };
  return Object.freeze(view);
};

/** Deterministically encode dense RGBA8 pixels into canonical PNG bytes. */
export const encodePngRgba = (width: number, height: number, rgba: Uint8Array): Uint8Array => {
  if (rgba.byteLength !== width * height * 4) {
    throw new RangeError('RGBA buffer length must equal width * height * 4');
  }
  return encodeCanonicalPng({ width, height, rgba: toCanonicalRgbaView(rgba) });
};

/** Returns true when every pixel has full opacity (alpha === 255). */
export const isOpaqueRgba = (rgba: Uint8Array): boolean => {
  for (let i = 3; i < rgba.byteLength; i += 4) {
    if (rgba[i] !== 255) return false;
  }
  return true;
};

const writePixel = (
  dst: Uint8Array,
  dstW: number,
  dx: number,
  dy: number,
  src: Uint8Array,
  srcOffset: number,
): void => {
  const out = (dy * dstW + dx) * 4;
  dst[out] = src[srcOffset]!;
  dst[out + 1] = src[srcOffset + 1]!;
  dst[out + 2] = src[srcOffset + 2]!;
  dst[out + 3] = src[srcOffset + 3]!;
};

/** Blit a source RGBA image into an atlas with clamped edge bleed padding on all borders. */
export const blitWithEdgeBleed = (
  src: DecodedPng,
  dst: Uint8Array,
  dstW: number,
  dstX: number,
  dstY: number,
  pad: number,
): void => {
  for (let y = -pad; y < src.height + pad; y += 1) {
    const sy = Math.max(0, Math.min(src.height - 1, y));
    for (let x = -pad; x < src.width + pad; x += 1) {
      const sx = Math.max(0, Math.min(src.width - 1, x));
      writePixel(dst, dstW, dstX + x, dstY + y, src.rgba, (sy * src.width + sx) * 4);
    }
  }
};

/** Fill a rectangular region plus its edge bleed margin with a constant RGBA color. */
export const fillSolidWithBleed = (
  dst: Uint8Array,
  dstW: number,
  x: number,
  y: number,
  w: number,
  h: number,
  pad: number,
  rgbaTuple: readonly [number, number, number, number],
): void => {
  const [r, g, b, a] = rgbaTuple;
  for (let row = y - pad; row < y + h + pad; row += 1) {
    for (let col = x - pad; col < x + w + pad; col += 1) {
      const out = (row * dstW + col) * 4;
      dst[out] = r;
      dst[out + 1] = g;
      dst[out + 2] = b;
      dst[out + 3] = a;
    }
  }
};
