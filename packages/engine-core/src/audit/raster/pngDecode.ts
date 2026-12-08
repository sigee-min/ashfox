import { decodeBase64Bytes } from '@ashfox/internal-contracts';

interface DecodedPngRgba {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

interface HuffTable {
  readonly maxBits: number;
  readonly counts: Uint16Array;
  readonly symbols: Uint16Array;
}

interface BitReader {
  readonly parts: readonly Uint8Array[];
  partIdx: number;
  partPos: number;
  bitBuf: number;
  bitCount: number;
}

const LEN_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
];
const LEN_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const DIST_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const buildHuff = (lengths: Uint8Array): HuffTable => {
  const maxBits = lengths.reduce((m, l) => Math.max(m, l), 0);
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

const FIXED_LIT = (() => {
  const lens = new Uint8Array(288);
  lens.fill(8, 0, 144);
  lens.fill(9, 144, 256);
  lens.fill(7, 256, 280);
  lens.fill(8, 280, 288);
  return buildHuff(lens);
})();

const FIXED_DIST = buildHuff(new Uint8Array(32).fill(5));

const readByte = (r: BitReader): number => {
  while (r.partIdx < r.parts.length) {
    const part = r.parts[r.partIdx]!;
    if (r.partPos < part.length) return part[r.partPos++]!;
    r.partIdx += 1;
    r.partPos = 0;
  }
  throw new Error('Unexpected end of DEFLATE stream.');
};

const readBit = (r: BitReader): number => {
  if (r.bitCount === 0) {
    r.bitBuf = readByte(r);
    r.bitCount = 8;
  }
  const bit = r.bitBuf & 1;
  r.bitBuf >>>= 1;
  r.bitCount -= 1;
  return bit;
};

const readBits = (r: BitReader, count: number): number => {
  let out = 0;
  for (let i = 0; i < count; i += 1) out |= readBit(r) << i;
  return out;
};

const decodeSym = (r: BitReader, h: HuffTable): number => {
  let code = 0;
  let first = 0;
  let idx = 0;
  for (let len = 1; len <= h.maxBits; len += 1) {
    code |= readBit(r);
    const count = h.counts[len]!;
    if (code - count < first) return h.symbols[idx + (code - first)]!;
    idx += count;
    first = (first + count) << 1;
    code <<= 1;
  }
  throw new Error('Invalid DEFLATE Huffman symbol.');
};

const readDynamicTables = (r: BitReader): { readonly lit: HuffTable; readonly dist: HuffTable } => {
  const hlit = readBits(r, 5) + 257;
  const hdist = readBits(r, 5) + 1;
  const hclen = readBits(r, 4) + 4;
  const clLens = new Uint8Array(19);
  for (let i = 0; i < hclen; i += 1) clLens[CL_ORDER[i]!] = readBits(r, 3);
  const clTree = buildHuff(clLens);
  const combined = new Uint8Array(hlit + hdist);
  let i = 0;
  while (i < combined.length) {
    const sym = decodeSym(r, clTree);
    if (sym < 16) {
      combined[i++] = sym;
      continue;
    }
    const repeat =
      sym === 16 ? 3 + readBits(r, 2) : sym === 17 ? 3 + readBits(r, 3) : 11 + readBits(r, 7);
    if (sym === 16 && i === 0) throw new Error('Invalid DEFLATE repeat code.');
    const val = sym === 16 ? combined[i - 1]! : 0;
    combined.fill(val, i, Math.min(combined.length, i + repeat));
    i += repeat;
  }
  return {
    lit: buildHuff(combined.subarray(0, hlit)),
    dist: buildHuff(combined.subarray(hlit)),
  };
};

interface InflateOut {
  data: Uint8Array;
  len: number;
  readonly maxBytes: number;
}

const appendByte = (buf: InflateOut, byte: number): void => {
  if (buf.len >= buf.maxBytes) throw new Error('DEFLATE stream exceeds expected image size.');
  if (buf.len >= buf.data.length) {
    const nextCap = Math.min(buf.maxBytes, Math.max(buf.len + 1, buf.data.length * 2));
    const next = new Uint8Array(nextCap);
    next.set(buf.data);
    buf.data = next;
  }
  buf.data[buf.len++] = byte;
};

const decodeBackRef = (r: BitReader, dist: HuffTable, out: InflateOut, sym: number): void => {
  const lenIdx = sym - 257;
  if (lenIdx < 0 || lenIdx >= LEN_BASE.length) throw new Error('Invalid DEFLATE length code.');
  const length = LEN_BASE[lenIdx]! + readBits(r, LEN_EXTRA[lenIdx]!);
  const dSym = decodeSym(r, dist);
  if (dSym >= DIST_BASE.length) throw new Error('Invalid DEFLATE distance code.');
  const distance = DIST_BASE[dSym]! + readBits(r, DIST_EXTRA[dSym]!);
  if (distance <= 0 || distance > out.len) {
    throw new Error('Invalid DEFLATE back-reference distance.');
  }
  if (out.len + length > out.maxBytes) {
    throw new Error('DEFLATE stream exceeds expected image size.');
  }
  for (let k = 0; k < length; k += 1) appendByte(out, out.data[out.len - distance]!);
};

const inflateHuffmanBlock = (
  r: BitReader,
  lit: HuffTable,
  dist: HuffTable,
  out: InflateOut,
): void => {
  while (true) {
    const sym = decodeSym(r, lit);
    if (sym === 256) break;
    if (sym < 256) appendByte(out, sym);
    else decodeBackRef(r, dist, out, sym);
  }
};

const inflateStoredBlock = (r: BitReader, out: InflateOut): void => {
  r.bitBuf = 0;
  r.bitCount = 0;
  const len = readByte(r) | (readByte(r) << 8);
  const nlen = readByte(r) | (readByte(r) << 8);
  if ((len ^ nlen) !== 0xffff) throw new Error('Corrupted DEFLATE stored block length.');
  if (out.len + len > out.maxBytes) throw new Error('DEFLATE stream exceeds expected image size.');
  for (let i = 0; i < len; i += 1) appendByte(out, readByte(r));
};

const inflateZlib = (parsed: ParsedPngChunks, maxBytes: number): Uint8Array => {
  if (parsed.idatBytes < 6) throw new Error('Truncated zlib stream.');
  const { idatParts: parts } = parsed;
  const reader: BitReader = { parts, partIdx: 0, partPos: 0, bitBuf: 0, bitCount: 0 };
  readByte(reader);
  readByte(reader);
  const data = new Uint8Array(Math.min(1024, Math.max(1, maxBytes)));
  const out: InflateOut = { data, len: 0, maxBytes };
  let final = 0;
  while (final === 0) {
    final = readBit(reader);
    const btype = readBits(reader, 2);
    if (btype === 0) inflateStoredBlock(reader, out);
    else if (btype === 1) inflateHuffmanBlock(reader, FIXED_LIT, FIXED_DIST, out);
    else if (btype === 2) {
      const trees = readDynamicTables(reader);
      inflateHuffmanBlock(reader, trees.lit, trees.dist, out);
    } else throw new Error('Unsupported DEFLATE block type.');
  }
  return out.data.subarray(0, out.len);
};

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

const filterPred = (filter: number, a: number, b: number, c: number): number => {
  if (filter === 1) return a;
  if (filter === 2) return b;
  if (filter === 3) return (a + b) >> 1;
  if (filter === 4) return paeth(a, b, c);
  return 0;
};

const unfilterRow = (
  raw: Uint8Array,
  rowOffset: number,
  prev: Uint8Array | null,
  prevBase: number,
  out: Uint8Array,
  outBase: number,
  plan: PngDecodePlan,
): void => {
  const filter = raw[rowOffset]!;
  const inBase = rowOffset + 1;
  for (let x = 0; x < plan.rowBytes; x += 1) {
    const a = x >= plan.bpp ? out[outBase + x - plan.bpp]! : 0;
    const b = prev ? prev[prevBase + x]! : 0;
    const c = x >= plan.bpp && prev ? prev[prevBase + x - plan.bpp]! : 0;
    out[outBase + x] = (raw[inBase + x]! + filterPred(filter, a, b, c)) & 0xff;
  }
};

const isStandardIhdr = (payload: Uint8Array): boolean =>
  payload[10] === 0 && payload[11] === 0 && payload[12] === 0;

/**
 * Canonical memory budget enforced before zlib inflation or pixel allocation:
 * 4096x4096 pixels, 64 MiB RGBA8, 16,384 IDAT chunks, 64 MiB compressed IDAT, 144 MiB peak.
 */
const PNG_DECODE_BUDGET = {
  maxPixels: 4096 * 4096,
  maxRgbaBytes: 4096 * 4096 * 4,
  maxIdatChunks: 16_384,
  maxIdatBytes: 64 * 1024 * 1024,
  maxPeakBytes: 144 * 1024 * 1024,
} as const;

type ParsedPngChunks = {
  readonly width: number;
  readonly height: number;
  readonly colorType: number;
  readonly bitDepth: number;
  readonly plte: Uint8Array | null;
  readonly trns: Uint8Array | null;
  readonly idatParts: readonly Uint8Array[];
  readonly idatBytes: number;
};

const appendIdatChunk = (
  parts: Uint8Array[],
  total: number,
  payload: Uint8Array,
): number | null => {
  const next = total + payload.length;
  if (parts.length >= PNG_DECODE_BUDGET.maxIdatChunks || next > PNG_DECODE_BUDGET.maxIdatBytes)
    return null;
  parts.push(payload);
  return next;
};

const hasPngHeader = (bytes: Uint8Array): boolean =>
  bytes.length >= 33 && bytes[0] === 137 && bytes[1] === 80;

const isIhdrChunk = (kind: string, len: number): boolean => kind === 'IHDR' && len === 13;

const parsePngChunks = (bytes: Uint8Array): ParsedPngChunks | null => {
  if (!hasPngHeader(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  let validIhdr = false;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idatParts: Uint8Array[] = [];
  let idatBytes = 0;
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const len = view.getUint32(offset);
    if (len > bytes.length - offset - 12) return null;
    const kind = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const payload = bytes.subarray(offset + 8, offset + 8 + len);
    if (kind === 'IEND') break;
    if (isIhdrChunk(kind, len)) {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      bitDepth = payload[8]!;
      colorType = payload[9]!;
      validIhdr = isStandardIhdr(payload);
    } else if (kind === 'PLTE') plte = payload;
    else if (kind === 'tRNS') trns = payload;
    else if (kind === 'IDAT') {
      const next = appendIdatChunk(idatParts, idatBytes, payload);
      if (next === null) return null;
      idatBytes = next;
    }
    offset += 12 + len;
  }
  return validIhdr
    ? { width, height, colorType, bitDepth, plte, trns, idatParts, idatBytes }
    : null;
};

type PngDecodePlan = {
  readonly rowBytes: number;
  readonly bpp: number;
  readonly expectedBytes: number;
  readonly rgbaBytes: number;
};

const rgbColorKeyAlpha = (r: number, g: number, b: number, trns: Uint8Array | null): number =>
  trns && trns.byteLength >= 6 && r === trns[1] && g === trns[3] && b === trns[5] ? 0 : 255;

/** Byte layout of one scanline: RGB/RGBA are 8-bit only, indexed is 1/2/4/8-bit. */
const scanlineLayout = (
  colorType: number,
  bitDepth: number,
  width: number,
): { readonly rowBytes: number; readonly bpp: number } | null => {
  if (colorType === 6 && bitDepth === 8) return { rowBytes: width * 4, bpp: 4 };
  if (colorType === 2 && bitDepth === 8) return { rowBytes: width * 3, bpp: 3 };
  if (colorType === 3 && [1, 2, 4, 8].includes(bitDepth)) {
    return { rowBytes: Math.ceil((width * bitDepth) / 8), bpp: 1 };
  }
  return null;
};

const scratchRowBytes = (colorType: number, height: number, rowBytes: number): number =>
  colorType === 6 ? 0 : height > 1 ? rowBytes * 2 : rowBytes;

const inflateGrowthPeakBytes = (expectedBytes: number): number => {
  let cap = Math.min(1024, Math.max(1, expectedBytes));
  let prevCap = 0;
  while (cap < expectedBytes) {
    prevCap = cap;
    cap = Math.min(expectedBytes, cap * 2);
  }
  return prevCap + cap;
};

const planPngDecode = (parsed: ParsedPngChunks): PngDecodePlan | null => {
  const { width, height, colorType, bitDepth, plte, idatBytes } = parsed;
  if (width <= 0 || height <= 0 || (colorType === 3 && plte === null)) return null;
  const layout = scanlineLayout(colorType, bitDepth, width);
  if (layout === null) return null;
  const pixels = width * height;
  if (!Number.isSafeInteger(pixels) || pixels <= 0 || pixels > PNG_DECODE_BUDGET.maxPixels)
    return null;
  const rgbaBytes = pixels * 4;
  const expectedBytes = (layout.rowBytes + 1) * height;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) return null;
  const peakBytes = Math.max(
    idatBytes + inflateGrowthPeakBytes(expectedBytes),
    idatBytes + expectedBytes + rgbaBytes + scratchRowBytes(colorType, height, layout.rowBytes),
  );
  if (
    !Number.isSafeInteger(peakBytes) ||
    rgbaBytes > PNG_DECODE_BUDGET.maxRgbaBytes ||
    peakBytes > PNG_DECODE_BUDGET.maxPeakBytes
  ) {
    return null;
  }
  return { rowBytes: layout.rowBytes, bpp: layout.bpp, expectedBytes, rgbaBytes };
};

const expandRgbRowToRgba = (
  row: Uint8Array,
  rgba: Uint8Array,
  rgbaBase: number,
  parsed: ParsedPngChunks,
): void => {
  for (let x = 0; x < parsed.width; x += 1) {
    const src = x * 3;
    const dst = rgbaBase + x * 4;
    const r = row[src]!;
    const g = row[src + 1]!;
    const b = row[src + 2]!;
    rgba[dst] = r;
    rgba[dst + 1] = g;
    rgba[dst + 2] = b;
    rgba[dst + 3] = rgbColorKeyAlpha(r, g, b, parsed.trns);
  }
};

const expandIndexedRowToRgba = (
  row: Uint8Array,
  rgba: Uint8Array,
  rgbaBase: number,
  parsed: ParsedPngChunks,
): void => {
  const { width, bitDepth, trns } = parsed;
  const plte = parsed.plte!;
  const perByte = 8 / bitDepth;
  const mask = (1 << bitDepth) - 1;
  for (let x = 0; x < width; x += 1) {
    const byte = row[Math.floor(x / perByte)]!;
    const idx = (byte >>> (8 - bitDepth * ((x % perByte) + 1))) & mask;
    const dst = rgbaBase + x * 4;
    const pal = idx * 3;
    rgba[dst] = plte[pal] ?? 0;
    rgba[dst + 1] = plte[pal + 1] ?? 0;
    rgba[dst + 2] = plte[pal + 2] ?? 0;
    rgba[dst + 3] = trns && idx < trns.length ? trns[idx]! : 255;
  }
};

const decodeRgbaScanlines = (raw: Uint8Array, height: number, plan: PngDecodePlan): Uint8Array => {
  const rgba = new Uint8Array(plan.rgbaBytes);
  const stride = plan.rowBytes + 1;
  for (let y = 0; y < height; y += 1) {
    const prev = y > 0 ? rgba : null;
    unfilterRow(raw, y * stride, prev, (y - 1) * plan.rowBytes, rgba, y * plan.rowBytes, plan);
  }
  return rgba;
};

const decodeExpandedScanlines = (
  raw: Uint8Array,
  parsed: ParsedPngChunks,
  plan: PngDecodePlan,
): Uint8Array => {
  const rgba = new Uint8Array(plan.rgbaBytes);
  const stride = plan.rowBytes + 1;
  let currRow = new Uint8Array(plan.rowBytes);
  let prevRow = parsed.height > 1 ? new Uint8Array(plan.rowBytes) : null;
  for (let y = 0; y < parsed.height; y += 1) {
    unfilterRow(raw, y * stride, y > 0 ? prevRow : null, 0, currRow, 0, plan);
    const rgbaBase = y * parsed.width * 4;
    if (parsed.colorType === 2) expandRgbRowToRgba(currRow, rgba, rgbaBase, parsed);
    else expandIndexedRowToRgba(currRow, rgba, rgbaBase, parsed);
    if (prevRow) [prevRow, currRow] = [currRow, prevRow];
  }
  return rgba;
};

/** Decode raw PNG bytes into RGBA8 pixels, or null if malformed/unsupported. */
export const decodePngBytesRgba = (bytes: Uint8Array): DecodedPngRgba | null => {
  try {
    const parsed = parsePngChunks(bytes);
    if (!parsed || parsed.idatParts.length === 0) return null;
    const plan = planPngDecode(parsed);
    if (plan === null) return null;
    const raw = inflateZlib(parsed, plan.expectedBytes);
    if (raw.length < plan.expectedBytes) return null;
    const rgba =
      parsed.colorType === 6
        ? decodeRgbaScanlines(raw, parsed.height, plan)
        : decodeExpandedScanlines(raw, parsed, plan);
    return { width: parsed.width, height: parsed.height, rgba };
  } catch {
    return null;
  }
};

/** Decode a base64 PNG payload into RGBA8 pixels, or null if malformed/unsupported. */
export const decodePngBase64Rgba = (base64: string): DecodedPngRgba | null => {
  try {
    return decodePngBytesRgba(decodeBase64Bytes(base64));
  } catch {
    return null;
  }
};
