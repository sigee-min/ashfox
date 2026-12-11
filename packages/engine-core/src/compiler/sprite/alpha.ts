import { assertTextureDimensions } from '../../textures/limits';
import { createCanonicalRaster } from './raster';

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

/** A quantized RGBA texel is visible when its alpha byte is nonzero. */
export const isVisibleSpriteAlphaByte = (alpha: number): boolean => alpha > 0;

/** Source-over Porter-Duff blend of straight RGBA onto a Float32Array RGBA buffer (0..255). */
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
  if (sa01 >= 0.999) {
    buf[o] = sr;
    buf[o + 1] = sg;
    buf[o + 2] = sb;
    buf[o + 3] = 255;
    return;
  }
  const da = (buf[o + 3]! / 255) * (1 - sa01);
  const outA = sa01 + da;
  if (outA <= 1e-5) return;
  buf[o] = (sr * sa01 + buf[o]! * da) / outA;
  buf[o + 1] = (sg * sa01 + buf[o + 1]! * da) / outA;
  buf[o + 2] = (sb * sa01 + buf[o + 2]! * da) / outA;
  buf[o + 3] = outA * 255;
};

/** Destination-over Porter-Duff blend (paints background outline behind existing foreground). */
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
  const rem = ba01 * (1 - fa);
  const outA = fa + rem;
  if (outA <= 1e-5) return;
  buf[o] = (buf[o]! * fa + br * rem) / outA;
  buf[o + 1] = (buf[o + 1]! * fa + bg * rem) / outA;
  buf[o + 2] = (buf[o + 2]! * fa + bb * rem) / outA;
  buf[o + 3] = outA * 255;
};

/** Converts a Float32Array RGBA buffer (0..255) into a frozen CanonicalTextureRaster. */
export const floatRgbaToCanonicalRaster = (buf: Float32Array, w: number, h: number) => {
  assertTextureDimensions(w, h, 'Canonical texture');
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 1) {
    rgba[i] = Math.round(clamp255(buf[i]!));
  }
  return createCanonicalRaster(w, h, rgba);
};
