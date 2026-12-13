import type { TextureFilter } from '../../../../model/textureFilter';
import { exactByteLength } from '../../../../textures/limits';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { sealCanonicalRgba } from '../../../../textures/textureRecipe/raster';
import type { GltfSampler } from '../contract';

export interface MegaAtlasRect {
  readonly u0: number;
  readonly v0: number;
  readonly uSpan: number;
  readonly vSpan: number;
}

export const DEFAULT_UV_INSET_TEXELS = 1 / 16;
const LINEAR_UV_INSET_TEXELS = 0.5;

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

/** Deduplicate glTF samplers by the shared texture filter authority (repeat wrapping). */
export const ensureGltfSampler = (samplers: GltfSampler[], filter: TextureFilter): number => {
  const hit = samplers.findIndex(
    (s) =>
      s.magFilter === filter.magFilter &&
      s.minFilter === filter.minFilter &&
      s.wrapS === 10497 &&
      s.wrapT === 10497,
  );
  if (hit >= 0) return hit;
  return (
    samplers.push({
      magFilter: filter.magFilter,
      minFilter: filter.minFilter,
      wrapS: 10497,
      wrapT: 10497,
    }) - 1
  );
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

interface AtlasPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Copy an RGBA buffer into a target atlas rect with clamped border bleed padding. */
export const blitPaddedRgba = (
  dst: Uint8Array,
  dstW: number,
  src: ArrayLike<number>,
  srcW: number,
  srcH: number,
  px: number,
  py: number,
  pad: number,
  forceOpaqueAlpha: boolean,
): void => {
  copyAtlasMap(
    dst,
    dstW,
    src,
    srcW,
    srcH,
    { x: px, y: py, width: srcW, height: srcH },
    pad,
    forceOpaqueAlpha,
  );
};

// Apply the same nearest-neighbour mapping to model and structure maps. Clamp
// in destination space so padding duplicates the last sampled texel when shrinking.
const copyAtlasMap = (
  dst: Uint8Array,
  dstW: number,
  src: ArrayLike<number>,
  srcW: number,
  srcH: number,
  { x: px, y: py, width, height }: AtlasPlacement,
  pad: number,
  forceOpaqueAlpha: boolean,
): void => {
  for (let dy = -pad; dy < height + pad; dy += 1) {
    const sy = Math.floor((Math.max(0, Math.min(height - 1, dy)) * srcH) / height);
    const dstRow = (py + dy) * dstW;
    const srcRow = sy * srcW;
    for (let dx = -pad; dx < width + pad; dx += 1) {
      const sx = Math.floor((Math.max(0, Math.min(width - 1, dx)) * srcW) / width);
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
const fillPaddedSolidRgba = (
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

/** Consume a finished RGBA8 page synchronously. No raster or writable alias escapes. */
export const encodeAtlasPng = (width: number, height: number, bytes: Uint8Array): Uint8Array => {
  if (exactByteLength(bytes) !== width * height * 4) {
    throw new RangeError('Atlas pixels must contain exactly four bytes per texel.');
  }
  return encodeCanonicalPng({ width, height, rgba: sealCanonicalRgba(bytes) });
};

/** Blit an auxiliary atlas channel image or fill with a solid fallback RGBA value. */
export const blitAtlasAuxChannel = (
  dst: Uint8Array,
  atlasW: number,
  src:
    | { readonly width: number; readonly height: number; readonly rgba: ArrayLike<number> }
    | undefined,
  p: AtlasPlacement,
  pad: number,
  fallback: readonly [number, number, number, number],
): void => {
  if (src) copyAtlasMap(dst, atlasW, src.rgba, src.width, src.height, p, pad, false);
  else fillPaddedSolidRgba(dst, atlasW, p.width, p.height, p.x, p.y, pad, fallback);
};
