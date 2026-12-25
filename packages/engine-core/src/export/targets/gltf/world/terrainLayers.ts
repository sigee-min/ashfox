/** The mip chain of one terrain array layer: sRGB alpha-weighted, linear data or renormalized normals. */

type TerrainChannelMode = 'srgb' | 'linear' | 'normal';

export interface TerrainMipLevel {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const srgbToLinear = (c: number): number =>
  c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);

const linearToSrgb = (c: number): number => {
  const v = c <= 0 ? 0 : c >= 1 ? 1 : c;
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
};

const toByte = (v: number): number => (v <= 0 ? 0 : v >= 1 ? 255 : Math.round(v * 255));

const downsampleSrgb = (
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array => {
  const dst = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    const sy0 = Math.min(sh - 1, y * 2);
    const sy1 = Math.min(sh - 1, sy0 + 1);
    for (let x = 0; x < dw; x += 1) {
      const sx0 = Math.min(sw - 1, x * 2);
      const sx1 = Math.min(sw - 1, sx0 + 1);
      const i0 = (sy0 * sw + sx0) * 4;
      const i1 = (sy0 * sw + sx1) * 4;
      const i2 = (sy1 * sw + sx0) * 4;
      const i3 = (sy1 * sw + sx1) * 4;
      const taps = [i0, i1, i2, i3];
      let aSum = 0;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      for (const idx of taps) {
        const a = src[idx + 3]! / 255;
        aSum += a;
        rSum += srgbToLinear(src[idx]! / 255) * a;
        gSum += srgbToLinear(src[idx + 1]! / 255) * a;
        bSum += srgbToLinear(src[idx + 2]! / 255) * a;
      }
      const out = (y * dw + x) * 4;
      if (aSum > 1e-6) {
        dst[out] = toByte(linearToSrgb(rSum / aSum));
        dst[out + 1] = toByte(linearToSrgb(gSum / aSum));
        dst[out + 2] = toByte(linearToSrgb(bSum / aSum));
      } else {
        let fr = 0;
        let fg = 0;
        let fb = 0;
        for (const idx of taps) {
          fr += srgbToLinear(src[idx]! / 255);
          fg += srgbToLinear(src[idx + 1]! / 255);
          fb += srgbToLinear(src[idx + 2]! / 255);
        }
        dst[out] = toByte(linearToSrgb(fr * 0.25));
        dst[out + 1] = toByte(linearToSrgb(fg * 0.25));
        dst[out + 2] = toByte(linearToSrgb(fb * 0.25));
      }
      dst[out + 3] = toByte(aSum * 0.25);
    }
  }
  return dst;
};

const downsampleLinear = (
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array => {
  const dst = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    const sy0 = Math.min(sh - 1, y * 2);
    const sy1 = Math.min(sh - 1, sy0 + 1);
    for (let x = 0; x < dw; x += 1) {
      const sx0 = Math.min(sw - 1, x * 2);
      const sx1 = Math.min(sw - 1, sx0 + 1);
      const i0 = (sy0 * sw + sx0) * 4;
      const i1 = (sy0 * sw + sx1) * 4;
      const i2 = (sy1 * sw + sx0) * 4;
      const i3 = (sy1 * sw + sx1) * 4;
      const out = (y * dw + x) * 4;
      for (let c = 0; c < 4; c += 1) {
        dst[out + c] = Math.round(
          (src[i0 + c]! + src[i1 + c]! + src[i2 + c]! + src[i3 + c]!) * 0.25,
        );
      }
    }
  }
  return dst;
};

const downsampleNormal = (
  src: Uint8Array,
  sw: number,
  sh: number,
  dw: number,
  dh: number,
): Uint8Array => {
  const dst = new Uint8Array(dw * dh * 4);
  for (let y = 0; y < dh; y += 1) {
    const sy0 = Math.min(sh - 1, y * 2);
    const sy1 = Math.min(sh - 1, sy0 + 1);
    for (let x = 0; x < dw; x += 1) {
      const sx0 = Math.min(sw - 1, x * 2);
      const sx1 = Math.min(sw - 1, sx0 + 1);
      const i0 = (sy0 * sw + sx0) * 4;
      const i1 = (sy0 * sw + sx1) * 4;
      const i2 = (sy1 * sw + sx0) * 4;
      const i3 = (sy1 * sw + sx1) * 4;
      const taps = [i0, i1, i2, i3];
      let nx = 0;
      let ny = 0;
      let nz = 0;
      let a = 0;
      for (const idx of taps) {
        nx += (src[idx]! / 255) * 2 - 1;
        ny += (src[idx + 1]! / 255) * 2 - 1;
        nz += (src[idx + 2]! / 255) * 2 - 1;
        a += src[idx + 3]!;
      }
      const len = Math.hypot(nx, ny, nz);
      const out = (y * dw + x) * 4;
      if (len > 1e-6) {
        dst[out] = toByte((nx / len) * 0.5 + 0.5);
        dst[out + 1] = toByte((ny / len) * 0.5 + 0.5);
        dst[out + 2] = toByte((nz / len) * 0.5 + 0.5);
      } else {
        dst[out] = 128;
        dst[out + 1] = 128;
        dst[out + 2] = 255;
      }
      dst[out + 3] = Math.round(a * 0.25);
    }
  }
  return dst;
};

/**
 * Generates an aligned mip chain preserving authored level-0 inputs for later art passes.
 * Uses alpha-weighted linear-light filtering for `'srgb'`, linear averaging for `'linear'`
 * (packed height/roughness/AO/metallic), and unit-length vector renormalization for `'normal'`.
 */
export const buildTerrainMipChain = (
  level0Rgba: Uint8Array,
  width: number,
  height: number,
  mode: TerrainChannelMode,
): TerrainMipLevel[] => {
  if (level0Rgba.byteLength !== width * height * 4) {
    throw new RangeError(
      `Expected ${width * height * 4} RGBA bytes for level 0, got ${level0Rgba.byteLength}`,
    );
  }
  const levels: TerrainMipLevel[] = [{ width, height, data: level0Rgba.slice() }];
  let w = width;
  let h = height;
  while (w > 1 || h > 1) {
    const prev = levels[levels.length - 1]!.data;
    const nw = Math.max(1, w >> 1);
    const nh = Math.max(1, h >> 1);
    const next =
      mode === 'srgb'
        ? downsampleSrgb(prev, w, h, nw, nh)
        : mode === 'normal'
          ? downsampleNormal(prev, w, h, nw, nh)
          : downsampleLinear(prev, w, h, nw, nh);
    levels.push({ width: nw, height: nh, data: next });
    w = nw;
    h = nh;
  }
  return levels;
};
