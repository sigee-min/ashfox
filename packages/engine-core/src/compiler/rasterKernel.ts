import { clamp01 } from '@ashfox/internal-contracts';
import type { TextureCanvasDetail } from '../model/texture';
import { linearChannelToSrgb, srgbChannelToLinear } from '../textures/colorSpace';

export type Bounds = readonly [number, number, number, number];
export const EMPTY_BOUNDS: Bounds = [0, 0, 0, 0];
export const ORTHO_OFFSETS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

export const wrapIndex = (v: number, size: number): number => ((v % size) + size) % size;

export const inBounds = (x: number, y: number, w: number, h: number): boolean =>
  x >= 0 && y >= 0 && x < w && y < h;

export const clampBounds = (
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  w: number,
  h: number,
): Bounds => {
  const cx0 = Math.max(0, Math.min(w, Math.floor(x0)));
  const cy0 = Math.max(0, Math.min(h, Math.floor(y0)));
  const cx1 = Math.max(cx0, Math.min(w, Math.ceil(x1)));
  const cy1 = Math.max(cy0, Math.min(h, Math.ceil(y1)));
  return cx1 > cx0 && cy1 > cy0 ? [cx0, cy0, cx1, cy1] : EMPTY_BOUNDS;
};

export const hasRectMargin = (
  x: number,
  y: number,
  w: number,
  h: number,
  maxW: number,
  maxH: number,
  margin = 1,
): boolean => x >= margin && y >= margin && x + w + margin <= maxW && y + h + margin <= maxH;

export const forEachBounds = (
  [x0, y0, x1, y1]: Bounds,
  stride: number,
  visit: (x: number, y: number, idx: number) => void,
): void => {
  for (let y = y0; y < y1; y += 1) {
    const row = y * stride;
    for (let x = x0; x < x1; x += 1) visit(x, y, row + x);
  }
};

export const forEachRect = (
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  stride: number,
  visit: (lx: number, ly: number, idx: number) => void,
): void => {
  for (let y = 0; y < rh; y += 1) {
    const row = (ry + y) * stride + rx;
    for (let x = 0; x < rw; x += 1) visit(x, y, row + x);
  }
};

export const clearRect = (
  buf: Float32Array | Uint8Array,
  stride: number,
  [x0, y0, x1, y1]: Bounds,
  val: number,
): void => {
  if (x1 <= x0 || y1 <= y0) return;
  if (x0 === 0 && x1 === stride) {
    buf.fill(val, y0 * stride, y1 * stride);
    return;
  }
  for (let y = y0; y < y1; y += 1) buf.fill(val, y * stride + x0, y * stride + x1);
};

export const writeRgba = (
  buf: Uint8Array | Float32Array,
  o: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void => {
  buf[o] = r;
  buf[o + 1] = g;
  buf[o + 2] = b;
  buf[o + 3] = a;
};

export const fillRgbaRect = (
  buf: Uint8Array | Float32Array,
  stride: number,
  [x0, y0, w, h]: Bounds,
  r: number,
  g: number,
  b: number,
  a: number,
): void => forEachRect(x0, y0, w, h, stride, (_x, _y, idx) => writeRgba(buf, idx * 4, r, g, b, a));

export const toLinearByte = (c: number): number => srgbChannelToLinear(clamp01(c / 255));

export const mixLinearByte = (
  c0: number,
  w0: number,
  c1: number,
  w1: number,
  invA: number,
): number => linearChannelToSrgb((toLinearByte(c0) * w0 + toLinearByte(c1) * w1) * invA) * 255;

export const groupBy = <T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> => {
  const result = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const list = result.get(key);
    if (list) list.push(item);
    else result.set(key, [item]);
  }
  return result;
};

export const freezeDetailSpan = (
  id: string,
  color: string,
  x: number,
  y: number,
  width: number,
  height: number,
): TextureCanvasDetail => Object.freeze({ id, color, alpha: 255, x, y, width, height });
