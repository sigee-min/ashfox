import { nextPow2 } from '../../../../math/scalar';
import { compareText } from '../../../../stableOrder';

export interface PackRectInput {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface PackedAtlasResult {
  readonly atlas: readonly [number, number];
  readonly origins: ReadonlyMap<string, readonly [number, number]>;
}

export interface AtlasGutterPolicy {
  readonly gutterPx: number;
}

export const AUTO_ATLAS_GUTTER_PX = 2;

export const DEFAULT_ATLAS_GUTTER_POLICY: AtlasGutterPolicy = Object.freeze({
  gutterPx: AUTO_ATLAS_GUTTER_PX,
});

interface FreeRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const MAX_ATLAS_DIM = 4096;
const MIN_ATLAS_DIM = 16;

const sortedItems = (items: readonly PackRectInput[]): readonly PackRectInput[] =>
  [...items].sort(
    (left, right) =>
      Math.max(right.width, right.height) - Math.max(left.width, left.height) ||
      right.width * right.height - left.width * left.height ||
      compareText(left.id, right.id),
  );

const findBestFreeRect = (free: readonly FreeRect[], rw: number, rh: number): FreeRect | null => {
  let best: FreeRect | null = null;
  let bestShort = Infinity;
  let bestLong = Infinity;
  for (const f of free) {
    if (rw > f.w || rh > f.h) continue;
    const shortFit = Math.min(f.w - rw, f.h - rh);
    const longFit = Math.max(f.w - rw, f.h - rh);
    const betterFit =
      shortFit < bestShort ||
      (shortFit === bestShort && longFit < bestLong) ||
      (shortFit === bestShort &&
        longFit === bestLong &&
        best !== null &&
        (f.y < best.y || (f.y === best.y && f.x < best.x)));
    if (betterFit) {
      best = { x: f.x, y: f.y, w: rw, h: rh };
      bestShort = shortFit;
      bestLong = longFit;
    }
  }
  return best;
};

const splitOverlappingRect = (f: FreeRect, placed: FreeRect, out: FreeRect[]): void => {
  const disjoint =
    placed.x >= f.x + f.w ||
    placed.x + placed.w <= f.x ||
    placed.y >= f.y + f.h ||
    placed.y + placed.h <= f.y;
  if (disjoint) {
    out.push(f);
    return;
  }
  if (placed.x > f.x) out.push({ x: f.x, y: f.y, w: placed.x - f.x, h: f.h });
  if (placed.x + placed.w < f.x + f.w) {
    out.push({ x: placed.x + placed.w, y: f.y, w: f.x + f.w - (placed.x + placed.w), h: f.h });
  }
  if (placed.y > f.y) out.push({ x: f.x, y: f.y, w: f.w, h: placed.y - f.y });
  if (placed.y + placed.h < f.y + f.h) {
    out.push({ x: f.x, y: placed.y + placed.h, w: f.w, h: f.y + f.h - (placed.y + placed.h) });
  }
};

const isContainedIn = (inner: FreeRect, outer: FreeRect): boolean =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w &&
  inner.y + inner.h <= outer.y + outer.h;

const pruneFreeRects = (rects: readonly FreeRect[]): FreeRect[] => {
  const kept: FreeRect[] = [];
  for (let i = 0; i < rects.length; i += 1) {
    const candidate = rects[i]!;
    let redundant = false;
    for (let j = 0; j < rects.length; j += 1) {
      if (i !== j && isContainedIn(candidate, rects[j]!)) {
        redundant = true;
        break;
      }
    }
    if (!redundant) kept.push(candidate);
  }
  return kept;
};

const packMaxRects = (
  items: readonly PackRectInput[],
  maxWidth: number,
  maxHeight: number,
  pad: number,
): Readonly<{
  readonly usedHeight: number;
  readonly origins: Map<string, readonly [number, number]>;
}> | null => {
  let free: FreeRect[] = [{ x: 0, y: 0, w: maxWidth, h: maxHeight }];
  const origins = new Map<string, readonly [number, number]>();
  const pad2 = pad * 2;
  let usedHeight = 0;
  for (const item of items) {
    const slotW = item.width + pad2;
    const slotH = item.height + pad2;
    const placed = findBestFreeRect(free, slotW, slotH);
    if (placed === null) return null;
    origins.set(item.id, Object.freeze([placed.x + pad, placed.y + pad] as const));
    if (placed.y + placed.h > usedHeight) usedHeight = placed.y + placed.h;
    const split: FreeRect[] = [];
    for (const f of free) splitOverlappingRect(f, placed, split);
    free = pruneFreeRects(split);
  }
  return { usedHeight, origins };
};

const tryAutoCandidate = (
  sorted: readonly PackRectInput[],
  width: number,
  pad: number,
): PackedAtlasResult | null => {
  if (width > MAX_ATLAS_DIM) return null;
  const packed = packMaxRects(sorted, width, MAX_ATLAS_DIM, pad);
  if (packed === null) return null;
  const height = nextPow2(Math.max(MIN_ATLAS_DIM, packed.usedHeight), MIN_ATLAS_DIM, MAX_ATLAS_DIM);
  if (height > MAX_ATLAS_DIM || packed.usedHeight > height) return null;
  return Object.freeze({
    atlas: Object.freeze([width, height] as const),
    origins: packed.origins,
  });
};

const initialWidthFor = (items: readonly PackRectInput[], pad: number): number => {
  let area = 0;
  let maxWidth = MIN_ATLAS_DIM;
  const pad2 = pad * 2;
  for (const item of items) {
    const slotW = item.width + pad2;
    const slotH = item.height + pad2;
    area += slotW * slotH;
    if (slotW > maxWidth) maxWidth = slotW;
  }
  const target = Math.max(maxWidth, Math.ceil(Math.sqrt(area * 1.05)));
  return nextPow2(target, MIN_ATLAS_DIM, MAX_ATLAS_DIM);
};

const pickBetterLayout = (
  best: PackedAtlasResult | null,
  candidate: PackedAtlasResult | null,
): PackedAtlasResult | null => {
  if (candidate === null) return best;
  if (best === null) return candidate;
  const bestArea = best.atlas[0] * best.atlas[1];
  const candArea = candidate.atlas[0] * candidate.atlas[1];
  if (candArea < bestArea) return candidate;
  if (candArea === bestArea && candidate.atlas[0] < best.atlas[0]) return candidate;
  return best;
};

/**
 * Deterministically packs chart rectangles onto an integer texture grid using
 * MaxRects Best-Short-Side-Fit with deterministic gutter padding.
 */
export const packCharts = (
  items: readonly PackRectInput[],
  explicitAtlas: readonly [number, number] | null,
  policy: AtlasGutterPolicy = DEFAULT_ATLAS_GUTTER_POLICY,
): PackedAtlasResult | null => {
  const sorted = sortedItems(items);
  const pad = Math.max(0, Math.ceil(policy.gutterPx / 2));
  if (explicitAtlas !== null) {
    const packed = packMaxRects(sorted, explicitAtlas[0], explicitAtlas[1], pad);
    if (packed !== null) return Object.freeze({ atlas: explicitAtlas, origins: packed.origins });
    // Fail closed when the explicit atlas cannot hold even unpadded charts;
    // otherwise expand cleanly to the next power-of-2 so mandatory gutter fits.
    if (pad === 0 || packMaxRects(sorted, explicitAtlas[0], explicitAtlas[1], 0) === null) {
      return null;
    }
  }
  const startWidth = initialWidthFor(sorted, pad);
  let best: PackedAtlasResult | null = null;
  for (let width = startWidth; width <= MAX_ATLAS_DIM; width *= 2) {
    best = pickBetterLayout(best, tryAutoCandidate(sorted, width, pad));
  }
  return best;
};
