import { clamp01 } from '@ashfox/internal-contracts';
import { linearChannelToSrgb, srgbChannelToLinear } from '../../textures/colorSpace';
import { assertTextureDimensions } from '../../textures/limits';
import { createCanonicalRaster } from './raster';

const mixLin = (c0: number, w0: number, c1: number, w1: number, invA: number): number =>
  linearChannelToSrgb(
    (srgbChannelToLinear(clamp01(c0 / 255)) * w0 + srgbChannelToLinear(clamp01(c1 / 255)) * w1) *
      invA,
  ) * 255;

const writeSolid = (buf: Float32Array, o: number, r: number, g: number, b: number, a: number) => {
  buf[o] = r;
  buf[o + 1] = g;
  buf[o + 2] = b;
  buf[o + 3] = Math.min(1, a) * 255;
};

const blendPair = (
  buf: Float32Array,
  o: number,
  sr: number,
  sg: number,
  sb: number,
  sw: number,
  dw: number,
): void => {
  const outA = sw + dw;
  if (outA <= 1e-5) return;
  const invA = 1 / outA;
  buf[o] = mixLin(sr, sw, buf[o]!, dw, invA);
  buf[o + 1] = mixLin(sg, sw, buf[o + 1]!, dw, invA);
  buf[o + 2] = mixLin(sb, sw, buf[o + 2]!, dw, invA);
  buf[o + 3] = outA * 255;
};

/** A quantized RGBA texel is visible when its alpha byte is nonzero. */
export const isVisibleSpriteAlphaByte = (alpha: number): boolean => alpha > 0;

/** Source-over Porter-Duff blend in linear RGB onto a Float32Array sRGB RGBA buffer (0..255). */
export const blendPixelOver = (
  buf: Float32Array,
  idx: number,
  sr: number,
  sg: number,
  sb: number,
  sa01: number,
): void => {
  if (sa01 <= 0) return;
  const o = idx * 4;
  const da = (buf[o + 3]! / 255) * (1 - sa01);
  if (sa01 >= 0.999 || da <= 1e-6) writeSolid(buf, o, sr, sg, sb, sa01);
  else blendPair(buf, o, sr, sg, sb, sa01, da);
};

/** Destination-over Porter-Duff blend in linear RGB (paints background outline behind foreground). */
export const blendPixelUnder = (
  buf: Float32Array,
  idx: number,
  br: number,
  bg: number,
  bb: number,
  ba01: number,
): void => {
  if (ba01 <= 0) return;
  const o = idx * 4;
  const fa = buf[o + 3]! / 255;
  if (fa >= 0.999) return;
  if (fa <= 1e-6) writeSolid(buf, o, br, bg, bb, ba01);
  else blendPair(buf, o, br, bg, bb, ba01 * (1 - fa), fa);
};

/** Converts a Float32Array RGBA buffer (0..255) into a frozen CanonicalTextureRaster. */
export const floatRgbaToCanonicalRaster = (buf: Float32Array, w: number, h: number) => {
  assertTextureDimensions(w, h, 'Canonical texture');
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 1) {
    const v = buf[i]!;
    rgba[i] = Math.round(v < 0 ? 0 : v > 255 ? 255 : v);
  }
  return createCanonicalRaster(w, h, rgba);
};
