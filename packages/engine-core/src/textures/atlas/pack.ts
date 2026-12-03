import { nextPow2 } from '../../math/scalar';
import { compareText } from '@ashfox/internal-contracts';
import {
  resolveAtlasPadding,
  type AtlasPaddingPolicy,
  type AtlasPlacement,
  type AtlasRectInput,
  type PackedAtlasLayout,
  type ResolvedAtlasPadding,
} from './contract';

const DEFAULT_SHELF_POLICY: AtlasPaddingPolicy = Object.freeze({
  gutterPx: 4,
  borderMarginPx: 2,
  minDim: 1,
});

const tryShelfPack = (
  items: readonly AtlasRectInput[],
  width: number,
  resolved: ResolvedAtlasPadding,
): PackedAtlasLayout | null => {
  const { gutterPx, borderMarginPx, minDim, maxDim } = resolved;
  const innerW = width - 2 * borderMarginPx + gutterPx;
  if (innerW <= 0) return null;
  const placements = new Map<string, AtlasPlacement>();
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const item of items) {
    const slotW = item.width + gutterPx;
    const slotH = item.height + gutterPx;
    if (slotW > innerW) return null;
    if (x + slotW > innerW) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    placements.set(item.id, {
      x: borderMarginPx + x,
      y: borderMarginPx + y,
      width: item.width,
      height: item.height,
    });
    x += slotW;
    rowH = Math.max(rowH, slotH);
  }
  const usedHeight = y + rowH > 0 ? y + rowH - gutterPx + 2 * borderMarginPx : 0;
  const height = nextPow2(Math.max(minDim, usedHeight), minDim, maxDim);
  if (usedHeight > height || height > maxDim) return null;
  return { width, height, placements };
};

const pickSquarestLayout = (
  best: PackedAtlasLayout | null,
  candidate: PackedAtlasLayout | null,
): PackedAtlasLayout | null => {
  if (!candidate) return best;
  if (!best) return candidate;
  const candArea = candidate.width * candidate.height;
  const bestArea = best.width * best.height;
  if (candArea < bestArea) return candidate;
  if (
    candArea === bestArea &&
    Math.max(candidate.width, candidate.height) < Math.max(best.width, best.height)
  ) {
    return candidate;
  }
  return best;
};

/**
 * Deterministic power-of-2 shelf packer returning `null` if items exceed `maxDim` capacity.
 */
export const packShelfAtlas = (
  items: readonly AtlasRectInput[],
  policy: AtlasPaddingPolicy = DEFAULT_SHELF_POLICY,
): PackedAtlasLayout | null => {
  const resolved = resolveAtlasPadding({ minDim: 1, ...policy });
  const { gutterPx, borderMarginPx, minDim, maxDim } = resolved;
  const sorted = [...items].sort(
    (a, b) => b.height - a.height || b.width - a.width || compareText(a.id, b.id),
  );
  const maxSlotW = Math.max(0, ...sorted.map((i) => i.width + gutterPx));
  const minRequiredW = maxSlotW > 0 ? maxSlotW - gutterPx + 2 * borderMarginPx : minDim;
  const area = sorted.reduce((s, i) => s + (i.width + gutterPx) * (i.height + gutterPx), 0);
  const minW = Math.max(
    nextPow2(Math.max(minDim, minRequiredW), minDim, maxDim),
    nextPow2(Math.max(minDim, Math.ceil(Math.sqrt(area))), minDim, maxDim),
  );
  let best: PackedAtlasLayout | null = null;
  for (let w = minW; w <= maxDim; w *= 2) {
    best = pickSquarestLayout(best, tryShelfPack(sorted, w, resolved));
  }
  return best;
};

/**
 * Deterministic square-grid packer for uniform-size tiles with explicit `AtlasPaddingPolicy`.
 */
export const packUniformGridAtlas = (
  items: readonly AtlasRectInput[],
  policy: AtlasPaddingPolicy,
): PackedAtlasLayout => {
  const resolved = resolveAtlasPadding(policy);
  const { gutterPx, borderMarginPx, minDim, maxDim } = resolved;
  const sorted = [...items].sort((a, b) => compareText(a.id, b.id));
  const tileW = sorted.reduce((m, item) => Math.max(m, item.width), 0);
  const tileH = sorted.reduce((m, item) => Math.max(m, item.height), 0);
  const cols = Math.max(1, Math.ceil(Math.sqrt(sorted.length)));
  const rows = Math.max(1, Math.ceil(sorted.length / cols));
  const slotW = tileW + gutterPx;
  const slotH = tileH + gutterPx;
  const rawW = cols * slotW - gutterPx + 2 * borderMarginPx;
  const rawH = rows * slotH - gutterPx + 2 * borderMarginPx;
  const width = nextPow2(Math.max(minDim, rawW), minDim, maxDim);
  const height = nextPow2(Math.max(minDim, rawH), minDim, maxDim);
  const placements = new Map<string, AtlasPlacement>();
  for (let i = 0; i < sorted.length; i += 1) {
    const item = sorted[i]!;
    placements.set(item.id, {
      x: (i % cols) * slotW + borderMarginPx,
      y: Math.floor(i / cols) * slotH + borderMarginPx,
      width: item.width,
      height: item.height,
    });
  }
  return { width, height, placements };
};
