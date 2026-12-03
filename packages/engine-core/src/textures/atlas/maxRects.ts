import { nextPow2 } from '../../math/scalar';
import { compareText } from '@ashfox/internal-contracts';
import {
  DEFAULT_ATLAS_PADDING_POLICY,
  resolveAtlasPadding,
  type AtlasPaddingPolicy,
  type AtlasPlacement,
  type AtlasRectInput,
  type PackedAtlasLayout,
  type ResolvedAtlasPadding,
} from './contract';

interface FreeRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

const sortMaxRectItems = (items: readonly AtlasRectInput[]): readonly AtlasRectInput[] =>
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
  items: readonly AtlasRectInput[],
  maxWidth: number,
  maxHeight: number,
  gutterPx: number,
  borderMarginPx: number,
): Readonly<{
  readonly usedHeight: number;
  readonly placements: Map<string, AtlasPlacement>;
}> | null => {
  const innerW = maxWidth - 2 * borderMarginPx + gutterPx;
  const innerH = maxHeight - 2 * borderMarginPx + gutterPx;
  if (innerW <= 0 || innerH <= 0) return null;
  let free: FreeRect[] = [{ x: 0, y: 0, w: innerW, h: innerH }];
  const placements = new Map<string, AtlasPlacement>();
  let usedInnerH = 0;
  for (const item of items) {
    const slotW = item.width + gutterPx;
    const slotH = item.height + gutterPx;
    const placed = findBestFreeRect(free, slotW, slotH);
    if (placed === null) return null;
    placements.set(
      item.id,
      Object.freeze({
        x: borderMarginPx + placed.x,
        y: borderMarginPx + placed.y,
        width: item.width,
        height: item.height,
      }),
    );
    if (placed.y + placed.h > usedInnerH) usedInnerH = placed.y + placed.h;
    const split: FreeRect[] = [];
    for (const f of free) splitOverlappingRect(f, placed, split);
    free = pruneFreeRects(split);
  }
  const usedHeight = usedInnerH > 0 ? usedInnerH - gutterPx + 2 * borderMarginPx : 0;
  return { usedHeight, placements };
};

const tryAutoCandidate = (
  sorted: readonly AtlasRectInput[],
  width: number,
  resolved: ResolvedAtlasPadding,
): PackedAtlasLayout | null => {
  if (width > resolved.maxDim) return null;
  const packed = packMaxRects(
    sorted,
    width,
    resolved.maxDim,
    resolved.gutterPx,
    resolved.borderMarginPx,
  );
  if (packed === null) return null;
  const height = nextPow2(
    Math.max(resolved.minDim, packed.usedHeight),
    resolved.minDim,
    resolved.maxDim,
  );
  if (height > resolved.maxDim || packed.usedHeight > height) return null;
  return Object.freeze({ width, height, placements: packed.placements });
};

const initialWidthFor = (
  items: readonly AtlasRectInput[],
  resolved: ResolvedAtlasPadding,
): number => {
  let area = 0;
  let maxSlotW = 0;
  for (const item of items) {
    const slotW = item.width + resolved.gutterPx;
    const slotH = item.height + resolved.gutterPx;
    area += slotW * slotH;
    if (slotW > maxSlotW) maxSlotW = slotW;
  }
  const minRequiredW =
    maxSlotW > 0 ? maxSlotW - resolved.gutterPx + 2 * resolved.borderMarginPx : resolved.minDim;
  const target = Math.max(resolved.minDim, minRequiredW, Math.ceil(Math.sqrt(area * 1.05)));
  return nextPow2(target, resolved.minDim, resolved.maxDim);
};

const pickSmallerLayout = (
  best: PackedAtlasLayout | null,
  candidate: PackedAtlasLayout | null,
): PackedAtlasLayout | null => {
  if (candidate === null) return best;
  if (best === null) return candidate;
  const bestArea = best.width * best.height;
  const candArea = candidate.width * candidate.height;
  if (candArea < bestArea) return candidate;
  if (candArea === bestArea && candidate.width < best.width) return candidate;
  return best;
};

/**
 * Deterministically packs rectangles onto a power-of-2 texture grid using
 * MaxRects Best-Short-Side-Fit with explicit `AtlasPaddingPolicy`.
 */
export const packMaxRectsAtlas = (
  items: readonly AtlasRectInput[],
  policy: AtlasPaddingPolicy = DEFAULT_ATLAS_PADDING_POLICY,
): PackedAtlasLayout | null => {
  const resolved = resolveAtlasPadding({
    minDim: 16,
    ...policy,
  });
  const sorted = sortMaxRectItems(items);
  if (resolved.explicitSize !== null) {
    const [ew, eh] = resolved.explicitSize;
    const packed = packMaxRects(sorted, ew, eh, resolved.gutterPx, resolved.borderMarginPx);
    if (packed !== null) {
      return Object.freeze({ width: ew, height: eh, placements: packed.placements });
    }
    const unpaddedOk =
      (resolved.gutterPx === 0 && resolved.borderMarginPx === 0) ||
      packMaxRects(sorted, ew, eh, 0, 0) === null;
    if (unpaddedOk) return null;
  }
  const startWidth = initialWidthFor(sorted, resolved);
  let best: PackedAtlasLayout | null = null;
  for (let width = startWidth; width <= resolved.maxDim; width *= 2) {
    best = pickSmallerLayout(best, tryAutoCandidate(sorted, width, resolved));
  }
  return best;
};
