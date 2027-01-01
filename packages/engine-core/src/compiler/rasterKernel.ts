import type { TextureCanvasDetail } from '../model/texture';
type Bounds = readonly [number, number, number, number];
export const ORTHO_OFFSETS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

export const wrapIndex = (v: number, size: number): number => ((v % size) + size) % size;

export const inBounds = (x: number, y: number, w: number, h: number): boolean =>
  x >= 0 && y >= 0 && x < w && y < h;

export const hasRectMargin = (
  x: number,
  y: number,
  w: number,
  h: number,
  maxW: number,
  maxH: number,
  margin = 1,
): boolean => x >= margin && y >= margin && x + w + margin <= maxW && y + h + margin <= maxH;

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
  paint?: TextureCanvasDetail['paint'],
): TextureCanvasDetail =>
  Object.freeze({
    id,
    color,
    alpha: 255,
    x,
    y,
    width,
    height,
    ...(paint && { paint }),
  });
