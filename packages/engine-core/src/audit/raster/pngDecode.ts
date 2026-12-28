import { inflateZlibParts, pngFilterPred } from '../../textures/textureRecipe/pngHuffman';
import { preparePng, type ParsedPngChunks, type PngDecodePlan } from './pngLayout';

interface DecodedPngRgba {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

const inflateZlib = (parsed: ParsedPngChunks, maxBytes: number): Uint8Array => {
  if (parsed.idatBytes < 6) throw new Error('Truncated zlib stream.');
  return inflateZlibParts(parsed.idatParts, maxBytes);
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
    out[outBase + x] = (raw[inBase + x]! + pngFilterPred(filter, a, b, c)) & 0xff;
  }
};

const rgbColorKeyAlpha = (r: number, g: number, b: number, trns: Uint8Array | null): number =>
  trns && trns.byteLength >= 6 && r === trns[1] && g === trns[3] && b === trns[5] ? 0 : 255;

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

/** Read dimensions after structural and decode-budget checks, without inflating the image. */
export const readPngBytesDimensions = (
  bytes: Uint8Array,
): { readonly width: number; readonly height: number } | null => {
  const prepared = preparePng(bytes);
  return prepared === null
    ? null
    : { width: prepared.parsed.width, height: prepared.parsed.height };
};

const readPngScanlines = (bytes: Uint8Array) => {
  const prepared = preparePng(bytes);
  if (prepared === null) return null;
  const { parsed, plan } = prepared;
  const raw = inflateZlib(parsed, plan.expectedBytes);
  return raw.length < plan.expectedBytes ? null : { parsed, plan, raw };
};

/** Check the same structure, budgets and scanlines as the decoder without expanding to RGBA8. */
export const validatePngBytes = (bytes: Uint8Array): boolean => {
  try {
    return readPngScanlines(bytes) !== null;
  } catch {
    return false;
  }
};

/** Decode raw PNG bytes into RGBA8 pixels, or null if malformed/unsupported. */
export const decodePngBytesRgba = (bytes: Uint8Array): DecodedPngRgba | null => {
  try {
    const scanlines = readPngScanlines(bytes);
    if (scanlines === null) return null;
    const { parsed, plan, raw } = scanlines;
    const rgba =
      parsed.colorType === 6
        ? decodeRgbaScanlines(raw, parsed.height, plan)
        : decodeExpandedScanlines(raw, parsed, plan);
    return { width: parsed.width, height: parsed.height, rgba };
  } catch {
    return null;
  }
};
