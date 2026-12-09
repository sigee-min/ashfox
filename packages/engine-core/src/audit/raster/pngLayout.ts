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

export type ParsedPngChunks = {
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

export type PngDecodePlan = {
  readonly rowBytes: number;
  readonly bpp: number;
  readonly expectedBytes: number;
  readonly rgbaBytes: number;
};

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

export const preparePng = (bytes: Uint8Array) => {
  const parsed = parsePngChunks(bytes);
  if (!parsed || parsed.idatParts.length === 0) return null;
  const plan = planPngDecode(parsed);
  return plan === null ? null : { parsed, plan };
};
