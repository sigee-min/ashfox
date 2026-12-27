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

interface MaxRectsPackObserver {
  readonly onContainmentCheck?: () => void;
  readonly onPackAttempt?: () => void;
}

const findBestFreeRect = (free: readonly FreeRect[], rw: number, rh: number): FreeRect | null => {
  let best: FreeRect | null = null;
  let bestShort = Infinity;
  let bestLong = Infinity;
  for (const f of free) {
    if (rw > f.w || rh > f.h) continue;
    const shortFit = Math.min(f.w - rw, f.h - rh);
    const longFit = Math.max(f.w - rw, f.h - rh);
    if (
      shortFit < bestShort ||
      (shortFit === bestShort && longFit < bestLong) ||
      (shortFit === bestShort &&
        longFit === bestLong &&
        best !== null &&
        (f.y < best.y || (f.y === best.y && f.x < best.x)))
    ) {
      best = { x: f.x, y: f.y, w: rw, h: rh };
      bestShort = shortFit;
      bestLong = longFit;
    }
  }
  return best;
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

const updateFreeRects = (
  free: readonly FreeRect[],
  placed: FreeRect,
  onCheck?: () => void,
): FreeRect[] => {
  const untouched: FreeRect[] = [];
  const added: FreeRect[] = [];
  const px2 = placed.x + placed.w;
  const py2 = placed.y + placed.h;
  for (const f of free) {
    const fx2 = f.x + f.w;
    const fy2 = f.y + f.h;
    if (placed.x >= fx2 || px2 <= f.x || placed.y >= fy2 || py2 <= f.y) {
      untouched.push(f);
      continue;
    }
    if (placed.x > f.x) added.push({ x: f.x, y: f.y, w: placed.x - f.x, h: f.h });
    if (px2 < fx2) added.push({ x: px2, y: f.y, w: fx2 - px2, h: f.h });
    if (placed.y > f.y) added.push({ x: f.x, y: f.y, w: f.w, h: placed.y - f.y });
    if (py2 < fy2) added.push({ x: f.x, y: py2, w: f.w, h: fy2 - py2 });
  }
  const kept: FreeRect[] = [];
  for (const candidate of added) {
    if (isContainedInPrefix(candidate, kept, kept.length, onCheck)) continue;
    let write = 0;
    for (let i = 0; i < kept.length; i += 1) {
      const existing = kept[i]!;
      onCheck?.();
      if (!isContainedIn(existing, candidate)) kept[write++] = existing;
    }
    kept.length = write;
    kept.push(candidate);
  }
  const untouchedCount = untouched.length;
  for (const candidate of kept) {
    if (!isContainedInPrefix(candidate, untouched, untouchedCount, onCheck))
      untouched.push(candidate);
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
  for (const item of items) {
    const placed = findBestFreeRect(free, item.width + gutterPx, item.height + gutterPx);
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
    free = updateFreeRects(free, placed, observer?.onContainmentCheck);
  }
  return {
    usedHeight: usedInnerH > 0 ? usedInnerH - gutterPx + 2 * borderMarginPx : 0,
    placements,
  };
};

const searchAutoSizedLayout = (
  sorted: readonly AtlasRectInput[],
  resolved: ResolvedAtlasPadding,
  observer?: MaxRectsPackObserver,
): PackedAtlasLayout | null => {
  const { gutterPx, borderMarginPx, minDim, maxDim } = resolved;
  let totalSlotArea = 0;
  let maxSlotW = 0;
  let maxSlotH = 0;
  for (const item of sorted) {
    const slotW = item.width + gutterPx;
    const slotH = item.height + gutterPx;
    totalSlotArea += slotW * slotH;
    if (slotW > maxSlotW) maxSlotW = slotW;
    if (slotH > maxSlotH) maxSlotH = slotH;
  }
  const edge = 2 * borderMarginPx - gutterPx;
  const innerHeight = maxDim - edge;
  const minAreaWidth = innerHeight > 0 ? Math.ceil(totalSlotArea / innerHeight) : Infinity;
  const minWidth = nextPow2(Math.max(maxSlotW, minAreaWidth) + edge, minDim, maxDim);
  const minItemHeight = maxSlotH > 0 ? maxSlotH - gutterPx + 2 * borderMarginPx : 0;
  const minFloorHeight = nextPow2(Math.max(minDim, minItemHeight), minDim, maxDim);
  let best: PackedAtlasLayout | null = null;
  for (let width = minWidth; width <= maxDim; width *= 2) {
    if (best !== null && width * minFloorHeight >= best.width * best.height) break;
    const innerW = width - 2 * borderMarginPx + gutterPx;
    if (innerW <= 0) continue;
    const minAreaHeight =
      totalSlotArea > 0 ? totalSlotArea / innerW - gutterPx + 2 * borderMarginPx : 0;
    const minUsedHeight = Math.max(minItemHeight, minAreaHeight);
    if (minUsedHeight > maxDim) continue;
    const minHeight = nextPow2(Math.max(minDim, minUsedHeight), minDim, maxDim);
    if (minHeight > maxDim || minUsedHeight > minHeight) continue;
    if (best !== null && width * minHeight >= best.width * best.height) continue;
    const packed = packMaxRects(sorted, width, maxDim, gutterPx, borderMarginPx, observer);
    if (packed === null) continue;
    const height = nextPow2(Math.max(minDim, packed.usedHeight), minDim, maxDim);
    if (height > maxDim || packed.usedHeight > height) continue;
    const area = width * height;
    if (
      best === null ||
      area < best.width * best.height ||
      (area === best.width * best.height && width < best.width)
    ) {
      best = Object.freeze({ width, height, placements: packed.placements });
    }
  }
  return best;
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
  const maxDim = policy.maxDim ?? TEXTURE_MAX_RESOLUTION;
  const minDim = policy.minDim ?? Math.min(16, maxDim);
  if (!isTextureDimension(minDim) || !isTextureDimension(maxDim) || minDim > maxDim) return null;
  if (policy.explicitSize) {
    const [w, h] = policy.explicitSize;
    if (!isTextureDimension(w) || !isTextureDimension(h) || w > maxDim || h > maxDim) return null;
  }
  const resolved = resolveAtlasPadding({ ...policy, minDim, maxDim });
  const seen = new Set<string>();
  for (const { id } of items) {
    if (seen.has(id)) throw new RangeError(`Duplicate atlas slot id "${id}".`);
    seen.add(id);
  }
  const sorted = [...items].sort(
    (left, right) =>
      Math.max(right.width, right.height) - Math.max(left.width, left.height) ||
      right.width * right.height - left.width * left.height ||
      compareText(left.id, right.id),
  );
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
    if (
      (resolved.gutterPx === 0 && resolved.borderMarginPx === 0) ||
      packMaxRects(sorted, ew, eh, 0, 0, observer) === null
    ) {
      return null;
    }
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
  limit: number | readonly [number, number],
): readonly (AtlasPlacement & { readonly id: string })[] => {
  const [w, h] =
    typeof limit === 'number' ? [maxAtlasPageSize(limit), maxAtlasPageSize(limit)] : limit;
  let free: FreeRect[] = [{ x: 0, y: 0, w, h }];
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
