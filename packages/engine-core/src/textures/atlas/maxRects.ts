import { compareText, nextPow2 } from '@ashfox/internal-contracts';
import { isTextureDimension, TEXTURE_MAX_RESOLUTION } from '../limits';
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

interface MaxRectsPackObserver {
  readonly onContainmentCheck?: () => void;
  readonly onPackAttempt?: () => void;
}

interface PackItemBounds {
  readonly totalSlotArea: number;
  readonly minWidth: number;
  readonly minItemHeight: number;
}

const splitOverlappingFreeRects = (
  free: readonly FreeRect[],
  placed: FreeRect,
): Readonly<{ readonly untouched: FreeRect[]; readonly added: FreeRect[] }> => {
  const untouched: FreeRect[] = [];
  const added: FreeRect[] = [];
  for (const f of free) {
    const disjoint =
      placed.x >= f.x + f.w ||
      placed.x + placed.w <= f.x ||
      placed.y >= f.y + f.h ||
      placed.y + placed.h <= f.y;
    if (disjoint) {
      untouched.push(f);
      continue;
    }
    if (placed.x > f.x) added.push({ x: f.x, y: f.y, w: placed.x - f.x, h: f.h });
    if (placed.x + placed.w < f.x + f.w) {
      added.push({
        x: placed.x + placed.w,
        y: f.y,
        w: f.x + f.w - (placed.x + placed.w),
        h: f.h,
      });
    }
    if (placed.y > f.y) added.push({ x: f.x, y: f.y, w: f.w, h: placed.y - f.y });
    if (placed.y + placed.h < f.y + f.h) {
      added.push({
        x: f.x,
        y: placed.y + placed.h,
        w: f.w,
        h: f.y + f.h - (placed.y + placed.h),
      });
    }
  }
  return { untouched, added };
};

const isContainedIn = (inner: FreeRect, outer: FreeRect): boolean =>
  inner.x >= outer.x &&
  inner.y >= outer.y &&
  inner.x + inner.w <= outer.x + outer.w &&
  inner.y + inner.h <= outer.y + outer.h;

const isContainedInPrefix = (
  candidate: FreeRect,
  containers: readonly FreeRect[],
  count: number,
  onCheck?: () => void,
): boolean => {
  for (let i = 0; i < count; i += 1) {
    onCheck?.();
    if (isContainedIn(candidate, containers[i]!)) return true;
  }
  return false;
};

const pruneAddedSelf = (added: readonly FreeRect[], onCheck?: () => void): FreeRect[] => {
  const kept: FreeRect[] = [];
  for (const candidate of added) {
    if (isContainedInPrefix(candidate, kept, kept.length, onCheck)) continue;
    let write = 0;
    for (let i = 0; i < kept.length; i += 1) {
      const existing = kept[i]!;
      onCheck?.();
      if (!isContainedIn(existing, candidate)) {
        kept[write] = existing;
        write += 1;
      }
    }
    kept.length = write;
    kept.push(candidate);
  }
  return kept;
};

const updateFreeRects = (
  free: readonly FreeRect[],
  placed: FreeRect,
  onCheck?: () => void,
): FreeRect[] => {
  const { untouched, added } = splitOverlappingFreeRects(free, placed);
  const uniqueAdded = pruneAddedSelf(added, onCheck);
  const untouchedCount = untouched.length;
  for (const candidate of uniqueAdded) {
    if (!isContainedInPrefix(candidate, untouched, untouchedCount, onCheck)) {
      untouched.push(candidate);
    }
  }
  return untouched;
};

const packMaxRects = (
  items: readonly AtlasRectInput[],
  maxWidth: number,
  maxHeight: number,
  gutterPx: number,
  borderMarginPx: number,
  observer?: MaxRectsPackObserver,
): Readonly<{
  readonly usedHeight: number;
  readonly placements: Map<string, AtlasPlacement>;
}> | null => {
  observer?.onPackAttempt?.();
  const innerW = maxWidth - 2 * borderMarginPx + gutterPx;
  const innerH = maxHeight - 2 * borderMarginPx + gutterPx;
  if (innerW <= 0 || innerH <= 0) return null;
  let free: FreeRect[] = [{ x: 0, y: 0, w: innerW, h: innerH }];
  const placements = new Map<string, AtlasPlacement>();
  let usedInnerH = 0;
  const onCheck = observer?.onContainmentCheck;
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
    free = updateFreeRects(free, placed, onCheck);
  }
  const usedHeight = usedInnerH > 0 ? usedInnerH - gutterPx + 2 * borderMarginPx : 0;
  return { usedHeight, placements };
};

const tryAutoCandidate = (
  sorted: readonly AtlasRectInput[],
  width: number,
  resolved: ResolvedAtlasPadding,
  observer?: MaxRectsPackObserver,
): PackedAtlasLayout | null => {
  if (width > resolved.maxDim) return null;
  const packed = packMaxRects(
    sorted,
    width,
    resolved.maxDim,
    resolved.gutterPx,
    resolved.borderMarginPx,
    observer,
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

const computeItemBounds = (
  items: readonly AtlasRectInput[],
  resolved: ResolvedAtlasPadding,
): PackItemBounds => {
  let totalSlotArea = 0;
  let maxSlotW = 0;
  let maxSlotH = 0;
  for (const item of items) {
    const slotW = item.width + resolved.gutterPx;
    const slotH = item.height + resolved.gutterPx;
    totalSlotArea += slotW * slotH;
    if (slotW > maxSlotW) maxSlotW = slotW;
    if (slotH > maxSlotH) maxSlotH = slotH;
  }
  // Slots include the trailing gutter, but the page has two outer margins.
  const edge = 2 * resolved.borderMarginPx - resolved.gutterPx;
  const innerHeight = resolved.maxDim - edge;
  const minAreaWidth = innerHeight > 0 ? Math.ceil(totalSlotArea / innerHeight) : Infinity;
  const target = Math.max(maxSlotW, minAreaWidth) + edge;
  const minItemHeight =
    maxSlotH > 0 ? maxSlotH - resolved.gutterPx + 2 * resolved.borderMarginPx : 0;
  return {
    totalSlotArea,
    minWidth: nextPow2(target, resolved.minDim, resolved.maxDim),
    minItemHeight,
  };
};

const minPossibleHeightForWidth = (
  width: number,
  bounds: PackItemBounds,
  resolved: ResolvedAtlasPadding,
): number | null => {
  const innerW = width - 2 * resolved.borderMarginPx + resolved.gutterPx;
  if (innerW <= 0) return null;
  const minAreaHeight =
    bounds.totalSlotArea > 0
      ? bounds.totalSlotArea / innerW - resolved.gutterPx + 2 * resolved.borderMarginPx
      : 0;
  const minUsedHeight = Math.max(bounds.minItemHeight, minAreaHeight);
  if (minUsedHeight > resolved.maxDim) return null;
  const height = nextPow2(
    Math.max(resolved.minDim, minUsedHeight),
    resolved.minDim,
    resolved.maxDim,
  );
  if (height > resolved.maxDim || minUsedHeight > height) return null;
  return height;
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

const searchAutoSizedLayout = (
  sorted: readonly AtlasRectInput[],
  resolved: ResolvedAtlasPadding,
  observer?: MaxRectsPackObserver,
): PackedAtlasLayout | null => {
  const bounds = computeItemBounds(sorted, resolved);
  const minFloorHeight = nextPow2(
    Math.max(resolved.minDim, bounds.minItemHeight),
    resolved.minDim,
    resolved.maxDim,
  );
  let best: PackedAtlasLayout | null = null;
  for (let width = bounds.minWidth; width <= resolved.maxDim; width *= 2) {
    if (best !== null && width * minFloorHeight >= best.width * best.height) break;
    const minHeight = minPossibleHeightForWidth(width, bounds, resolved);
    if (minHeight === null) continue;
    if (best !== null && width * minHeight >= best.width * best.height) continue;
    best = pickSmallerLayout(best, tryAutoCandidate(sorted, width, resolved, observer));
  }
  return best;
};

const assertUniqueIds = (items: readonly AtlasRectInput[]): void => {
  const seen = new Set<string>();
  for (const { id } of items) {
    if (seen.has(id)) throw new RangeError(`Duplicate atlas slot id "${id}".`);
    seen.add(id);
  }
};

const resolvePage = (policy: AtlasPaddingPolicy): ResolvedAtlasPadding | null => {
  const maxDim = policy.maxDim ?? TEXTURE_MAX_RESOLUTION;
  const minDim = policy.minDim ?? Math.min(16, maxDim);
  const explicitSize = policy.explicitSize;
  if (!isTextureDimension(minDim) || !isTextureDimension(maxDim) || minDim > maxDim) return null;
  if (explicitSize) {
    const [width, height] = explicitSize;
    if (
      !isTextureDimension(width) ||
      !isTextureDimension(height) ||
      width > maxDim ||
      height > maxDim
    ) {
      return null;
    }
  }
  return resolveAtlasPadding({ ...policy, minDim, maxDim });
};

/**
 * Deterministically packs rectangles onto a power-of-2 texture grid using
 * MaxRects Best-Short-Side-Fit with explicit `AtlasPaddingPolicy`.
 */
export const packMaxRectsAtlas = (
  items: readonly AtlasRectInput[],
  policy: AtlasPaddingPolicy = DEFAULT_ATLAS_PADDING_POLICY,
  observer?: MaxRectsPackObserver,
): PackedAtlasLayout | null => {
  const resolved = resolvePage(policy);
  if (!resolved) return null;
  assertUniqueIds(items);
  const sorted = sortMaxRectItems(items);
  if (resolved.explicitSize !== null) {
    const [ew, eh] = resolved.explicitSize;
    const packed = packMaxRects(
      sorted,
      ew,
      eh,
      resolved.gutterPx,
      resolved.borderMarginPx,
      observer,
    );
    if (packed !== null) {
      return Object.freeze({ width: ew, height: eh, placements: packed.placements });
    }
    const unpaddedOk =
      (resolved.gutterPx === 0 && resolved.borderMarginPx === 0) ||
      packMaxRects(sorted, ew, eh, 0, 0, observer) === null;
    if (unpaddedOk) return null;
  }
  return searchAutoSizedLayout(sorted, resolved, observer);
};

export const maxAtlasPageSize = (limit: number) => 2 ** Math.floor(Math.log2(limit));

/** Keep the fitted prefix fixed while trying overflow slots in caller priority order.
 * Each padded slot includes the trailing gutter, so the free page includes both margins.
 */
export const extendPaddedAtlas = (
  prefix: readonly AtlasPlacement[],
  tail: readonly AtlasRectInput[],
  pad: number,
  limit: number,
): readonly (AtlasPlacement & { readonly id: string })[] => {
  const size = maxAtlasPageSize(limit);
  let free: FreeRect[] = [{ x: 0, y: 0, w: size, h: size }];
  for (const slot of prefix) {
    free = updateFreeRects(free, {
      x: slot.x - pad,
      y: slot.y - pad,
      w: slot.width + 2 * pad,
      h: slot.height + 2 * pad,
    });
  }
  const added = [];
  for (const item of tail) {
    const placed = findBestFreeRect(free, item.width + 2 * pad, item.height + 2 * pad);
    if (!placed) continue;
    added.push({ ...item, x: placed.x + pad, y: placed.y + pad });
    free = updateFreeRects(free, placed);
  }
  return added;
};
