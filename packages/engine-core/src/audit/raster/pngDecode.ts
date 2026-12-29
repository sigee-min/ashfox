import { inflatePngScanlines } from '../../textures/textureRecipe/pngHuffman';
import {
  decodePngScanlinesToRgba,
  parsePngChunks,
  pngScanlineLayout,
  type ParsedPngChunks,
} from '../../textures/textureRecipe/png';

interface DecodedPngRgba {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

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

const inflateGrowthPeakBytes = (expectedBytes: number): number => {
  let cap = Math.min(1024, Math.max(1, expectedBytes));
  let prevCap = 0;
  while (cap < expectedBytes) {
    prevCap = cap;
    cap = Math.min(expectedBytes, cap * 2);
  }
  return prevCap + cap;
};

const preparePng = (
  bytes: Uint8Array,
): {
  readonly parsed: ParsedPngChunks;
  readonly rowBytes: number;
  readonly bpp: number;
  readonly expectedBytes: number;
} | null => {
  try {
    const parsed = parsePngChunks(bytes, {
      maxIdatChunks: PNG_DECODE_BUDGET.maxIdatChunks,
      maxIdatBytes: PNG_DECODE_BUDGET.maxIdatBytes,
    });
    const { width, height, colorType, bitDepth, plte, idatBytes } = parsed;
    if (width <= 0 || height <= 0 || (colorType === 3 && plte === null)) return null;
    const { rowBytes, bpp } = pngScanlineLayout(colorType, bitDepth, width, false);
    const pixels = width * height;
    if (!Number.isSafeInteger(pixels) || pixels <= 0 || pixels > PNG_DECODE_BUDGET.maxPixels) {
      return null;
    }
    const rgbaBytes = pixels * 4;
    const expectedBytes = (rowBytes + 1) * height;
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) return null;
    const scratchBytes = colorType === 6 ? 0 : height > 1 ? rowBytes * 2 : rowBytes;
    const peakBytes = Math.max(
      idatBytes + inflateGrowthPeakBytes(expectedBytes),
      idatBytes + expectedBytes + rgbaBytes + scratchBytes,
    );
    if (
      !Number.isSafeInteger(peakBytes) ||
      rgbaBytes > PNG_DECODE_BUDGET.maxRgbaBytes ||
      peakBytes > PNG_DECODE_BUDGET.maxPeakBytes
    ) {
      return null;
    }
    return { parsed, rowBytes, bpp, expectedBytes };
  } catch {
    return null;
  }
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
  if (prepared === null || prepared.parsed.idatBytes < 6) return null;
  const raw = inflatePngScanlines(
    prepared.parsed.idatParts,
    prepared.expectedBytes,
    prepared.rowBytes + 1,
  );
  return { ...prepared, raw };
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
    const { parsed, rowBytes, bpp, raw } = scanlines;
    return {
      width: parsed.width,
      height: parsed.height,
      rgba: decodePngScanlinesToRgba(raw, parsed, rowBytes, bpp, true),
    };
  } catch {
    return null;
  }
};
