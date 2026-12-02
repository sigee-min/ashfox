import { nextPow2 } from '../../../../math/scalar';
import { compareText } from '../../../../stableOrder';
import type { CanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import type { GltfSampler } from '../contract';

export interface MegaAtlasRect {
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}

export interface AtlasBoxItem {
  readonly id: string;
  readonly width: number;
  readonly height: number;
}

export interface PackedAtlasPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PackedAtlasLayout {
  readonly width: number;
  readonly height: number;
  readonly placements: ReadonlyMap<string, PackedAtlasPlacement>;
}

const DEFAULT_ATLAS_PAD_PX = 2;
export const DEFAULT_UV_INSET_TEXELS = 1 / 16;
export const LINEAR_UV_INSET_TEXELS = 0.5;

/** Return the sub-texel UV safety inset width for the given texture sampling mode. */
export const uvInsetTexelsFor = (sampling: 'nearest' | 'linear'): number =>
  sampling === 'linear' ? LINEAR_UV_INSET_TEXELS : DEFAULT_UV_INSET_TEXELS;

const uvBounds = (
  uvs: readonly number[],
): Readonly<{ minU: number; maxU: number; minV: number; maxV: number }> => {
  let minU = Infinity;
  let maxU = -Infinity;
  let minV = Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < uvs.length; i += 2) {
    const u = uvs[i]!;
    const v = uvs[i + 1]!;
    if (u < minU) minU = u;
    if (u > maxU) maxU = u;
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  return { minU, maxU, minV, maxV };
};

/**
 * Inset normalized [0, 1] chart UVs strictly inward by a sub-texel safety margin
 * so GPU boundary sampling never steps across chart borders while preserving crisp texels.
 */
export const insetChartUvs = (
  uvs: readonly number[] | undefined,
  texWidth: number,
  texHeight: number,
  insetTexels = DEFAULT_UV_INSET_TEXELS,
): number[] | undefined => {
  if (!uvs || uvs.length < 2 || texWidth <= 0 || texHeight <= 0 || insetTexels <= 0) {
    return uvs ? [...uvs] : undefined;
  }
  const { minU, maxU, minV, maxV } = uvBounds(uvs);
  if (minU < -1e-4 || minV < -1e-4 || maxU > 1 + 1e-4 || maxV > 1 + 1e-4) {
    return [...uvs];
  }
  const uSpan = maxU - minU;
  const vSpan = maxV - minV;
  const du = uSpan > 0 ? Math.min(insetTexels / texWidth, uSpan * 0.25) : 0;
  const dv = vSpan > 0 ? Math.min(insetTexels / texHeight, vSpan * 0.25) : 0;
  const out = new Array<number>(uvs.length);
  for (let i = 0; i < uvs.length; i += 2) {
    out[i] = uSpan > 0 ? minU + du + ((uvs[i]! - minU) / uSpan) * (uSpan - 2 * du) : uvs[i]!;
    out[i + 1] =
      vSpan > 0 ? minV + dv + ((uvs[i + 1]! - minV) / vSpan) * (vSpan - 2 * dv) : uvs[i + 1]!;
  }
  return out;
};

/** Deduplicate glTF samplers globally so at most 2 samplers (nearest + linear) are emitted. */
export const ensureGltfSampler = (
  samplers: GltfSampler[],
  sampling: 'nearest' | 'linear',
): number => {
  const filter = sampling === 'nearest' ? 9728 : 9729;
  const hit = samplers.findIndex(
    (s) =>
      s.magFilter === filter && s.minFilter === filter && s.wrapS === 10497 && s.wrapT === 10497,
  );
  if (hit >= 0) return hit;
  return samplers.push({ magFilter: filter, minFilter: filter, wrapS: 10497, wrapT: 10497 }) - 1;
};

/** Remap normalized [0, 1] UVs into a packed mega-atlas sub-rect. */
export const remapUvsByRect = (
  uvs: readonly number[] | undefined,
  rect: MegaAtlasRect | undefined,
): number[] | undefined => {
  if (!uvs || !rect) return uvs ? [...uvs] : undefined;
  const out = new Array<number>(uvs.length);
  for (let i = 0; i < uvs.length; i += 2) {
    out[i] = rect.u0 + uvs[i]! * rect.uSpan;
    out[i + 1] = rect.v0 + uvs[i + 1]! * rect.vSpan;
  }
  return out;
};

const tryShelfPack = (
  items: readonly AtlasBoxItem[],
  width: number,
  pad: number,
): PackedAtlasLayout | null => {
  const placements = new Map<string, PackedAtlasPlacement>();
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const item of items) {
    const slotW = item.width + pad * 2;
    const slotH = item.height + pad * 2;
    if (slotW > width) return null;
    if (x + slotW > width) {
      x = 0;
      y += rowH;
      rowH = 0;
    }
    placements.set(item.id, { x: x + pad, y: y + pad, width: item.width, height: item.height });
    x += slotW;
    rowH = Math.max(rowH, slotH);
  }
  return { width, height: nextPow2(Math.max(1, y + rowH), 1), placements };
};

/** Deterministic power-of-2 shelf packer returning null if items exceed 4096x4096 capacity. */
export const tryPackAtlasBoxes = (
  items: readonly AtlasBoxItem[],
  pad = DEFAULT_ATLAS_PAD_PX,
): PackedAtlasLayout | null => {
  const sorted = [...items].sort(
    (a, b) => b.height - a.height || b.width - a.width || compareText(a.id, b.id),
  );
  const maxSlotW = Math.max(1, ...sorted.map((i) => i.width + pad * 2));
  const area = sorted.reduce((s, i) => s + (i.width + pad * 2) * (i.height + pad * 2), 0);
  const minW = Math.max(nextPow2(maxSlotW, 1), nextPow2(Math.ceil(Math.sqrt(area)), 1));
  let best: PackedAtlasLayout | null = null;
  for (let w = minW; w <= 4096; w *= 2) {
    const candidate = tryShelfPack(sorted, w, pad);
    if (!candidate || candidate.height > 4096) continue;
    const candArea = candidate.width * candidate.height;
    const bestArea = best ? best.width * best.height : Infinity;
    if (
      !best ||
      candArea < bestArea ||
      (candArea === bestArea &&
        Math.max(candidate.width, candidate.height) < Math.max(best.width, best.height))
    ) {
      best = candidate;
    }
  }
  return best;
};

/** Copy an RGBA buffer into a target atlas rect with clamped border bleed padding. */
export const blitPaddedRgba = (
  dst: Uint8Array,
  dstW: number,
  src: Uint8Array,
  srcW: number,
  srcH: number,
  px: number,
  py: number,
  pad: number,
  forceOpaqueAlpha: boolean,
): void => {
  for (let dy = -pad; dy < srcH + pad; dy += 1) {
    const sy = Math.max(0, Math.min(srcH - 1, dy));
    const dstRow = (py + dy) * dstW;
    const srcRow = sy * srcW;
    for (let dx = -pad; dx < srcW + pad; dx += 1) {
      const sx = Math.max(0, Math.min(srcW - 1, dx));
      const si = (srcRow + sx) * 4;
      const di = (dstRow + px + dx) * 4;
      dst[di] = src[si]!;
      dst[di + 1] = src[si + 1]!;
      dst[di + 2] = src[si + 2]!;
      dst[di + 3] = forceOpaqueAlpha ? 255 : src[si + 3]!;
    }
  }
};

/** Fill a target atlas rect (plus bleed border) with a constant RGBA value. */
export const fillPaddedSolidRgba = (
  dst: Uint8Array,
  dstW: number,
  w: number,
  h: number,
  px: number,
  py: number,
  pad: number,
  rgba: readonly [number, number, number, number],
): void => {
  for (let dy = -pad; dy < h + pad; dy += 1) {
    const dstRow = (py + dy) * dstW;
    for (let dx = -pad; dx < w + pad; dx += 1) {
      const di = (dstRow + px + dx) * 4;
      dst[di] = rgba[0];
      dst[di + 1] = rgba[1];
      dst[di + 2] = rgba[2];
      dst[di + 3] = rgba[3];
    }
  }
};

/** Wrap raw RGBA bytes as a frozen CanonicalTextureRaster for PNG encoding. */
export const wrapCanonicalRgba = (
  width: number,
  height: number,
  bytes: Uint8Array,
): CanonicalTextureRaster => ({
  width,
  height,
  rgba: Object.freeze({
    length: bytes.length,
    at: (i: number) => bytes[i]!,
    copy: () => new Uint8Array(bytes),
    *[Symbol.iterator]() {
      for (let i = 0; i < bytes.length; i += 1) yield bytes[i]!;
    },
  }),
});

/** Blit an auxiliary atlas channel image or fill with a solid fallback RGBA value. */
export const blitAtlasAuxChannel = (
  dst: Uint8Array,
  atlasW: number,
  src: Uint8Array | undefined,
  p: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  pad: number,
  fallback: readonly [number, number, number, number],
): void => {
  if (src) blitPaddedRgba(dst, atlasW, src, p.width, p.height, p.x, p.y, pad, false);
  else fillPaddedSolidRgba(dst, atlasW, p.width, p.height, p.x, p.y, pad, fallback);
};
