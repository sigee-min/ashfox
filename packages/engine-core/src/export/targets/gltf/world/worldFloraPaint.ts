export type FloraRgb = readonly [number, number, number];

export interface FloraCellCanvas {
  readonly rgba: Uint8Array;
  readonly size: number;
  readonly gutter: number;
}

const mixRgb = (a: FloraRgb, b: FloraRgb, t: number): FloraRgb => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

const hash1 = (n: number): number => {
  let h = n ^ 61 ^ (n >>> 16);
  h = Math.imul(h, 9);
  h ^= h >>> 4;
  h = Math.imul(h, 0x27d4eb2d);
  return ((h ^ (h >>> 15)) >>> 0) / 4294967296;
};

const setPx = (c: FloraCellCanvas, x: number, y: number, rgb: FloraRgb): void => {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < c.gutter || ix >= c.size - c.gutter || iy < c.gutter || iy >= c.size - c.gutter) return;
  const off = (iy * c.size + ix) * 4;
  c.rgba[off] = rgb[0];
  c.rgba[off + 1] = rgb[1];
  c.rgba[off + 2] = rgb[2];
  c.rgba[off + 3] = 255;
};

/** Nearest-neighbor pixel-art cell rasterizer upscaled into the inner `[gutter .. size - gutter)` box. */
export const paintPixelGrid = (
  c: FloraCellCanvas,
  gridW: number,
  gridH: number,
  draw: (px: (gx: number, gy: number, rgb: FloraRgb) => void) => void,
): void => {
  const inner = c.size - 2 * c.gutter;
  const setCell = (gx: number, gy: number, rgb: FloraRgb): void => {
    const ix = Math.round(gx);
    const iy = Math.round(gy);
    if (ix < 0 || ix >= gridW || iy < 0 || iy >= gridH) return;
    const x0 = c.gutter + Math.floor((ix * inner) / gridW);
    const x1 = c.gutter + Math.floor(((ix + 1) * inner) / gridW);
    const y0 = c.gutter + Math.floor((iy * inner) / gridH);
    const y1 = c.gutter + Math.floor(((iy + 1) * inner) / gridH);
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) setPx(c, x, y, rgb);
    }
  };
  draw(setCell);
};

/** Draws one crisp pixel-stepped blade flush from the bottom row `gridH - 1` up by `heightPx`. */
export const drawPixelBlade = (
  px: (gx: number, gy: number, rgb: FloraRgb) => void,
  baseX: number,
  gridH: number,
  heightPx: number,
  leanPx: number,
  widthPx: number,
  rootRgb: FloraRgb,
  tipRgb: FloraRgb,
): void => {
  for (let i = 0; i < heightPx; i += 1) {
    const t = i / Math.max(1, heightPx - 1);
    const x = Math.round(baseX + leanPx * t * t);
    const y = gridH - 1 - i;
    const w = t > 0.72 ? 1 : widthPx;
    const col = mixRgb(rootRgb, tipRgb, t);
    for (let dx = 0; dx < w; dx += 1) px(x + dx, y, col);
  }
};

export const drawDisc = (
  c: FloraCellCanvas,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rgb: FloraRgb,
): void => {
  const [x0, x1] = [Math.floor(cx - rx), Math.ceil(cx + rx)];
  const [y0, y1] = [Math.floor(cy - ry), Math.ceil(cy + ry)];
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = (x - cx) / Math.max(0.5, rx);
      const dy = (y - cy) / Math.max(0.5, ry);
      if (dx * dx + dy * dy <= 1) setPx(c, x, y, rgb);
    }
  }
};

const drawTaperedStroke = (
  c: FloraCellCanvas,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  bendX: number,
  bendY: number,
  wBase: number,
  wTip: number,
  cBase: FloraRgb,
  cTip: FloraRgb,
): void => {
  const len = Math.hypot(x1 - x0, y1 - y0);
  const steps = Math.max(16, Math.ceil(len * 1.8));
  const mx = (x0 + x1) * 0.5 + bendX;
  const my = (y0 + y1) * 0.5 + bendY;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const inv = 1 - t;
    const px = inv * inv * x0 + 2 * inv * t * mx + t * t * x1;
    const py = inv * inv * y0 + 2 * inv * t * my + t * t * y1;
    const r = (wBase + (wTip - wBase) * t) * 0.5;
    drawDisc(c, px, py, Math.max(0.6, r), Math.max(0.6, r), mixRgb(cBase, cTip, t));
  }
};

const drawLeafBlade = (
  c: FloraCellCanvas,
  cx: number,
  cy: number,
  ang: number,
  len: number,
  wid: number,
  baseCol: FloraRgb,
  tipCol: FloraRgb,
): void => {
  const [ca, sa] = [Math.cos(ang), Math.sin(ang)];
  const [px, py] = [-sa, ca];
  const steps = Math.max(12, Math.round(len));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const w = Math.sin(Math.pow(t, 0.75) * Math.PI) * wid * 0.5;
    const x = cx + ca * t * len;
    const y = cy + sa * t * len;
    const col = mixRgb(baseCol, tipCol, t);
    for (let d = -Math.ceil(w); d <= Math.ceil(w); d += 1) {
      if (Math.abs(d) <= w + 0.25) setPx(c, x + px * d, y + py * d, col);
    }
  }
};

/** 256px moss-draped fallen forest log with weathered bark and woodland ferns. */
export const paintFallenLog = (c: FloraCellCanvas): void => {
  const s = c.size;
  const yBase = s * 0.74;
  drawTaperedStroke(
    c,
    s * 0.08,
    yBase + s * 0.04,
    s * 0.92,
    yBase,
    0,
    -s * 0.02,
    s * 0.26,
    s * 0.22,
    [96, 72, 52],
    [116, 88, 64],
  );
  for (let i = 0; i < 18; i += 1) {
    const x = s * (0.14 + 0.72 * (i / 17));
    const r = s * (0.04 + 0.03 * hash1(i * 17));
    drawDisc(c, x, yBase - s * 0.07, r * 1.4, r, [74, 108, 52]);
    drawDisc(c, x - r * 0.3, yBase - s * 0.09, r, r * 0.7, [98, 134, 68]);
  }
  for (const [fx, ang, len] of [
    [0.34, -2.1, 0.22],
    [0.38, -1.2, 0.25],
    [0.64, -1.9, 0.2],
    [0.68, -0.9, 0.22],
  ] as const) {
    drawLeafBlade(
      c,
      s * fx,
      yBase - s * 0.1,
      ang,
      s * len,
      s * 0.055,
      [86, 124, 58],
      [134, 174, 86],
    );
  }
};
