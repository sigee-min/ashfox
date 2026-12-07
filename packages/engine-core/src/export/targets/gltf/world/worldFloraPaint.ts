export type FloraRgb = readonly [number, number, number];

export interface FloraCellCanvas {
  readonly rgba: Uint8Array;
  readonly size: number;
  readonly gutter: number;
}

export const mixRgb = (a: FloraRgb, b: FloraRgb, t: number): FloraRgb => [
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
  const invX = 1 / Math.max(0.5, rx);
  const invY = 1 / Math.max(0.5, ry);
  for (let y = y0; y <= y1; y += 1) {
    const dy = (y - cy) * invY;
    const dy2 = dy * dy;
    if (dy2 > 1) continue;
    for (let x = x0; x <= x1; x += 1) {
      const dx = (x - cx) * invX;
      if (dx * dx + dy2 <= 1) setPx(c, x, y, rgb);
    }
  }
};

export const drawTaperedStroke = (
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
  const steps = Math.max(16, Math.ceil(len * 1.6));
  const mx = (x0 + x1) * 0.5 + bendX;
  const my = (y0 + y1) * 0.5 + bendY;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const inv = 1 - t;
    const px = inv * inv * x0 + 2 * inv * t * mx + t * t * x1;
    const py = inv * inv * y0 + 2 * inv * t * my + t * t * y1;
    const r = Math.max(0.55, (wBase + (wTip - wBase) * t) * 0.5);
    drawDisc(c, px, py, r, r, mixRgb(cBase, cTip, t));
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
  const steps = Math.max(12, Math.round(len * 1.2));
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const w = Math.sin(Math.pow(t, 0.72) * Math.PI) * wid * 0.5;
    const x = cx + ca * t * len;
    const y = cy + sa * t * len;
    const col = mixRgb(baseCol, tipCol, t);
    const lim = Math.ceil(w);
    for (let d = -lim; d <= lim; d += 1) {
      if (Math.abs(d) <= w + 0.25) setPx(c, x + px * d, y + py * d, col);
    }
  }
};

/** Draws an organically arching grass/sedge blade flush from the bottom gutter to a crisp tapered tip. */
export const drawArchBlade = (
  c: FloraCellCanvas,
  baseFracX: number,
  heightFrac: number,
  leanFrac: number,
  baseWidthPx: number,
  rootRgb: FloraRgb,
  tipRgb: FloraRgb,
): readonly [number, number] => {
  const inner = c.size - 2 * c.gutter;
  const x0 = c.gutter + inner * baseFracX;
  const y0 = c.size - c.gutter - 1;
  const hPx = inner * heightFrac;
  const x1 = x0 + inner * leanFrac;
  const y1 = y0 - hPx;
  const steps = Math.max(24, Math.ceil(hPx * 1.4));
  const midRgb = mixRgb(rootRgb, tipRgb, 0.55);
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const arch = t * t * (0.45 + 0.55 * t);
    const cx = x0 + (x1 - x0) * arch;
    const cy = y0 - hPx * t;
    const taper = Math.pow(Math.max(0, 1 - t), 0.78);
    const halfW = Math.max(0.45, baseWidthPx * 0.5 * taper + 0.45 * (1 - t));
    const col = t < 0.5 ? mixRgb(rootRgb, midRgb, t * 2) : mixRgb(midRgb, tipRgb, (t - 0.5) * 2);
    const lim = Math.ceil(halfW);
    for (let dx = -lim; dx <= lim; dx += 1) {
      if (Math.abs(dx) <= halfW + 0.2) setPx(c, cx + dx, cy, col);
    }
  }
  return [x1, y1];
};

/** Draws an arching fern frond with paired tapering pinnae along both sides of the rachis. */
export const drawFernFrond = (
  c: FloraCellCanvas,
  baseFracX: number,
  heightFrac: number,
  leanFrac: number,
  pinnaSpanFrac: number,
  pairs: number,
  rootRgb: FloraRgb,
  tipRgb: FloraRgb,
): void => {
  const inner = c.size - 2 * c.gutter;
  const x0 = c.gutter + inner * baseFracX;
  const y0 = c.size - c.gutter - 1;
  const hPx = inner * heightFrac;
  const x1 = x0 + inner * leanFrac;
  drawArchBlade(c, baseFracX, heightFrac, leanFrac, inner * 0.032, rootRgb, tipRgb);
  for (let k = 1; k <= pairs; k += 1) {
    const t = 0.16 + (k / (pairs + 1)) * 0.78;
    const arch = t * t * (0.45 + 0.55 * t);
    const cx = x0 + (x1 - x0) * arch;
    const cy = y0 - hPx * t;
    const slopeAng = Math.atan2(-hPx, (x1 - x0) * (0.9 * t + 1.65 * t * t));
    const scale = Math.sin(Math.pow(1 - t * 0.78, 0.85) * Math.PI * 0.85);
    const len = inner * pinnaSpanFrac * Math.max(0.32, scale);
    const wid = Math.max(3.2, len * 0.36);
    const colBase = mixRgb(rootRgb, tipRgb, t * 0.75);
    drawLeafBlade(c, cx, cy, slopeAng - 0.88, len, wid, colBase, tipRgb);
    drawLeafBlade(c, cx, cy, slopeAng + 0.88, len, wid, colBase, tipRgb);
  }
};

/** Draws a crisp radial multi-petal wildflower blossom with shaded inner ring and pollen core. */
export const drawBlossom = (
  c: FloraCellCanvas,
  cx: number,
  cy: number,
  petals: number,
  radius: number,
  petalRgb: FloraRgb,
  hiRgb: FloraRgb,
  coreRgb: FloraRgb,
  angleOffset = 0,
): void => {
  const pLen = radius * 0.62;
  const pWid = radius * (petals <= 5 ? 0.48 : 0.34);
  for (let i = 0; i < petals; i += 1) {
    const a = angleOffset + (i * Math.PI * 2) / petals;
    const px = cx + Math.cos(a) * (radius * 0.42);
    const py = cy + Math.sin(a) * (radius * 0.42);
    drawDisc(c, px, py, pLen * 0.58, pWid * 0.58, petalRgb);
    drawDisc(
      c,
      px + Math.cos(a) * radius * 0.12,
      py + Math.sin(a) * radius * 0.12,
      pLen * 0.34,
      pWid * 0.34,
      hiRgb,
    );
  }
  drawDisc(c, cx, cy, radius * 0.34, radius * 0.34, coreRgb);
};

/** 256px moss-draped fallen forest log with weathered bark and woodland ferns. */
export const paintFallenLog = (c: FloraCellCanvas): void => {
  const s = c.size;
  const yBase = s * 0.78;
  drawTaperedStroke(
    c,
    s * 0.09,
    yBase + s * 0.04,
    s * 0.91,
    yBase,
    0,
    -s * 0.02,
    s * 0.24,
    s * 0.2,
    [96, 72, 52],
    [116, 88, 64],
  );
  for (let i = 0; i < 18; i += 1) {
    const x = s * (0.14 + 0.72 * (i / 17));
    const r = s * (0.04 + 0.03 * hash1(i * 17));
    drawDisc(c, x, yBase - s * 0.06, r * 1.4, r, [74, 108, 52]);
    drawDisc(c, x - r * 0.3, yBase - s * 0.08, r, r * 0.7, [98, 134, 68]);
  }
  for (const [fx, ang, len] of [
    [0.32, -2.1, 0.24],
    [0.37, -1.2, 0.27],
    [0.64, -1.9, 0.22],
    [0.69, -0.9, 0.24],
  ] as const) {
    drawLeafBlade(
      c,
      s * fx,
      yBase - s * 0.09,
      ang,
      s * len,
      s * 0.06,
      [86, 124, 58],
      [134, 174, 86],
    );
  }
};
