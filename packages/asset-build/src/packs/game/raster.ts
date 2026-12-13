import {
  decodePngBytesRgba,
  encodeCanonicalPng,
  extendPaddedAtlas,
  packMaxRectsAtlas,
  wrapCanonicalRgba,
  type AtlasPlacement,
} from '@ashfox/engine-core/exports/atlas';
import { compareText, nextPow2 } from '@ashfox/internal-contracts';

export const PACK_ATLAS_MIN_SIZE = 16;

/** Dense RGBA8 pixels decoded by the engine-core PNG reader (the only pack PNG codec). */
export interface DecodedPng {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

/** A packed slot keyed by the caller's id; geometry comes from engine-core `packMaxRectsAtlas`. */
export interface PackedRect extends AtlasPlacement {
  readonly id: string;
}

interface PackedRects {
  readonly width: number;
  readonly height: number;
  readonly slots: readonly PackedRect[];
}

/** Decode PNG bytes, or `null` when the engine-core reader rejects the layout. */
export const decodePackPng = (bytes: Uint8Array): DecodedPng | null => decodePngBytesRgba(bytes);

/** Encode dense RGBA8 pixels with the engine-core canonical PNG encoder. */
export const encodePackPng = (width: number, height: number, rgba: Uint8Array): Uint8Array =>
  encodeCanonicalPng(wrapCanonicalRgba(width, height, rgba));

/** Returns true when every pixel has full opacity (alpha === 255). */
export const isOpaqueRgba = (rgba: Uint8Array): boolean => {
  for (let i = 3; i < rgba.byteLength; i += 4) {
    if (rgba[i] !== 255) return false;
  }
  return true;
};

/**
 * Pack rectangles with `pad` bleed texels around each one using the engine-core MaxRects
 * atlas policy (gutter = 2·pad between slots, pad at the border). `null` when they do not fit.
 */
export const packPaddedRects = (
  items: readonly { readonly id: string; readonly width: number; readonly height: number }[],
  pad: number,
  maxDim: number,
): PackedRects | null => {
  if (items.length === 0) return { width: 0, height: 0, slots: [] };
  const layout = packMaxRectsAtlas(items, {
    gutterPx: pad * 2,
    borderMarginPx: pad,
    minDim: PACK_ATLAS_MIN_SIZE,
    maxDim,
  });
  if (layout === null) return null;
  // Slots are listed by id so manifests and blit order never depend on packing order.
  const slots = [...layout.placements]
    .map(([id, p]) => ({ id, ...p }))
    .sort((a, b) => compareText(a.id, b.id));
  return { width: layout.width, height: layout.height, slots };
};

/** Attempt each remaining slot once, then compact the selected set once if possible. */
export const fillPaddedPage = (
  prefix: PackedRects,
  tail: readonly { readonly id: string; readonly width: number; readonly height: number }[],
  pad: number,
  maxDim: number,
): PackedRects => {
  const added = extendPaddedAtlas(prefix.slots, tail, pad, maxDim);
  if (!added.length) return prefix;
  const slots = [...prefix.slots, ...added];
  const compact = packPaddedRects(slots, pad, maxDim);
  if (compact) return compact;
  let { width, height } = prefix;
  for (const slot of added) {
    width = Math.max(width, nextPow2(slot.x + slot.width + pad, PACK_ATLAS_MIN_SIZE));
    height = Math.max(height, nextPow2(slot.y + slot.height + pad, PACK_ATLAS_MIN_SIZE));
  }
  return { width, height, slots };
};
