import { compareText } from '@ashfox/internal-contracts';

export interface PackRectInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface PackedRect {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PackRectsOptions {
  readonly padding?: number;
  readonly maxWidth?: number;
  readonly maxHeight?: number;
  readonly powerOfTwo?: boolean;
}

export interface PackRectsResult {
  readonly width: number;
  readonly height: number;
  readonly slots: readonly PackedRect[];
}

interface FreeRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const DEFAULT_MAX_SIZE = 2048;

const isContainedIn = (a: FreeRect, b: FreeRect): boolean =>
  a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h;

const pruneContained = (rects: readonly FreeRect[]): FreeRect[] =>
  rects.filter((a, i) => !rects.some((b, j) => i !== j && isContainedIn(a, b)));

const splitFreeRect = (free: FreeRect, used: FreeRect): FreeRect[] => {
  const noOverlap =
    used.x >= free.x + free.w ||
    used.x + used.w <= free.x ||
    used.y >= free.y + free.h ||
    used.y + used.h <= free.y;
  if (noOverlap) return [free];
  const out: FreeRect[] = [];
  if (used.x > free.x) out.push({ x: free.x, y: free.y, w: used.x - free.x, h: free.h });
  if (used.x + used.w < free.x + free.w) {
    const right = used.x + used.w;
    out.push({ x: right, y: free.y, w: free.x + free.w - right, h: free.h });
  }
  if (used.y > free.y) out.push({ x: free.x, y: free.y, w: free.w, h: used.y - free.y });
  if (used.y + used.h < free.y + free.h) {
    const bottom = used.y + used.h;
    out.push({ x: free.x, y: bottom, w: free.w, h: free.y + free.h - bottom });
  }
  return out.filter((r) => r.w > 0 && r.h > 0);
};

const findBestPlacement = (
  freeRects: readonly FreeRect[],
  reqW: number,
  reqH: number,
): FreeRect | null => {
  let best: FreeRect | null = null;
  let bestShort = Number.POSITIVE_INFINITY;
  let bestLong = Number.POSITIVE_INFINITY;
  for (const r of freeRects) {
    if (r.w < reqW || r.h < reqH) continue;
    const remW = r.w - reqW;
    const remH = r.h - reqH;
    const shortSide = Math.min(remW, remH);
    const longSide = Math.max(remW, remH);
    const better =
      shortSide < bestShort ||
      (shortSide === bestShort && longSide < bestLong) ||
      (shortSide === bestShort &&
        longSide === bestLong &&
        best !== null &&
        (r.y < best.y || (r.y === best.y && r.x < best.x)));
    if (better) {
      bestShort = shortSide;
      bestLong = longSide;
      best = { x: r.x, y: r.y, w: reqW, h: reqH };
    }
  }
  return best;
};

const tryPackBin = (
  ordered: readonly PackRectInput[],
  binW: number,
  binH: number,
  pad: number,
): PackedRect[] | null => {
  let freeRects: FreeRect[] = [{ x: 0, y: 0, w: binW, h: binH }];
  const placed: PackedRect[] = [];
  for (const item of ordered) {
    const slotW = item.width + pad * 2;
    const slotH = item.height + pad * 2;
    const node = findBestPlacement(freeRects, slotW, slotH);
    if (!node) return null;
    placed.push({
      id: item.id,
      x: node.x + pad,
      y: node.y + pad,
      width: item.width,
      height: item.height,
    });
    freeRects = pruneContained(freeRects.flatMap((r) => splitFreeRect(r, node)));
  }
  return placed.sort((a, b) => compareText(a.id, b.id));
};

const powerOfTwoCandidates = (minDim: number, maxDim: number): number[] => {
  const dims: number[] = [];
  let v = 16;
  while (v <= maxDim) {
    if (v >= minDim) dims.push(v);
    v *= 2;
  }
  if (dims.length === 0 && minDim <= maxDim) dims.push(minDim);
  return dims;
};

const buildPotPairs = (
  minW: number,
  minH: number,
  minArea: number,
  maxW: number,
  maxH: number,
): readonly (readonly [number, number])[] => {
  const ws = powerOfTwoCandidates(minW, maxW);
  const hs = powerOfTwoCandidates(minH, maxH);
  const pairs: [number, number][] = [];
  for (const w of ws) {
    for (const h of hs) {
      if (w * h >= minArea) pairs.push([w, h]);
    }
  }
  return pairs.sort(
    (a, b) =>
      a[0] * a[1] - b[0] * b[1] || Math.abs(a[0] - a[1]) - Math.abs(b[0] - b[1]) || a[0] - b[0],
  );
};

const packTight = (
  ordered: readonly PackRectInput[],
  pad: number,
  maxW: number,
  maxH: number,
): PackRectsResult => {
  const slots = tryPackBin(ordered, maxW, maxH, pad);
  if (!slots) throw new RangeError(`Atlas items exceed ${maxW}x${maxH} bounds`);
  let width = 0;
  let height = 0;
  for (const s of slots) {
    width = Math.max(width, s.x + s.width + pad);
    height = Math.max(height, s.y + s.height + pad);
  }
  return { width, height, slots };
};

/** Deterministically pack rectangles with clamped edge-bleed padding using MaxRects BSSF. */
export const packRectangles = (
  items: readonly PackRectInput[],
  options: PackRectsOptions = {},
): PackRectsResult => {
  const pad = options.padding ?? 2;
  const maxW = options.maxWidth ?? DEFAULT_MAX_SIZE;
  const maxH = options.maxHeight ?? DEFAULT_MAX_SIZE;
  if (!Number.isSafeInteger(pad) || pad < 0 || pad > 16) {
    throw new RangeError('Atlas padding must be an integer between 0 and 16');
  }
  if (items.length === 0) return { width: 0, height: 0, slots: [] };
  const ordered = [...items].sort(
    (a, b) => b.height - a.height || b.width - a.width || compareText(a.id, b.id),
  );
  let minW = 0;
  let minH = 0;
  let minArea = 0;
  for (const item of ordered) {
    if (item.width <= 0 || item.height <= 0) {
      throw new RangeError(`Atlas item "${item.id}" must have positive dimensions`);
    }
    minW = Math.max(minW, item.width + pad * 2);
    minH = Math.max(minH, item.height + pad * 2);
    minArea += (item.width + pad * 2) * (item.height + pad * 2);
  }
  if (options.powerOfTwo === false) return packTight(ordered, pad, maxW, maxH);
  for (const [w, h] of buildPotPairs(minW, minH, minArea, maxW, maxH)) {
    const slots = tryPackBin(ordered, w, h, pad);
    if (slots) return { width: w, height: h, slots };
  }
  throw new RangeError(`Atlas items exceed maximum ${maxW}x${maxH} capacity`);
};
