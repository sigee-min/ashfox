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

const drawNeedleTwig = (
  c: FloraCellCanvas,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  needleLen: number,
  seed: number,
  coreCol: FloraRgb,
  midCol: FloraRgb,
  tipCol: FloraRgb,
): void => {
  drawTaperedStroke(c, x0, y0, x1, y1, 0, -2, 4.2, 1.5, [118, 92, 70], [136, 108, 82]);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const len = Math.max(1, Math.hypot(dx, dy));
  const [ux, uy] = [dx / len, dy / len];
  const [nx, ny] = [-uy, ux];
  drawTaperedStroke(c, x0, y0, x1, y1, 0, 0, 2.8, 1.0, coreCol, midCol);
  const count = Math.max(14, Math.round(len / 2.2));
  for (let i = 1; i <= count; i += 1) {
    const t = i / count;
    const bx = x0 + dx * t;
    const by = y0 + dy * t;
    const nLen = needleLen * (1.08 - 0.5 * t) * (0.8 + 0.38 * hash1(seed + i * 7));
    for (const side of [-1, 1] as const) {
      const sweep = 0.64 + 0.26 * hash1(seed + i * 13 + side);
      const tx = bx + (ux * sweep + nx * side * 0.88) * nLen;
      const ty = by + (uy * sweep + ny * side * 0.88) * nLen;
      const col = mixRgb(coreCol, midCol, 0.35 + 0.65 * t);
      drawTaperedStroke(c, bx, by, tx, ty, 0, 0, 3.2, 1.05, col, tipCol);
    }
  }
};

/** 256px crisp botanical conifer needle bough spray (dense overlapping needles for linear tinting). */
export const paintConiferBough = (c: FloraCellCanvas): void => {
  const s = c.size;
  const twigs: readonly [number, number, number, number, number, number][] = [
    [s * 0.5, s * 0.95, s * 0.5, s * 0.1, s * 0.16, 11],
    [s * 0.5, s * 0.84, s * 0.12, s * 0.6, s * 0.13, 19],
    [s * 0.5, s * 0.82, s * 0.88, s * 0.56, s * 0.13, 29],
    [s * 0.5, s * 0.68, s * 0.14, s * 0.42, s * 0.12, 41],
    [s * 0.5, s * 0.66, s * 0.86, s * 0.38, s * 0.12, 53],
    [s * 0.5, s * 0.5, s * 0.18, s * 0.25, s * 0.11, 71],
    [s * 0.5, s * 0.48, s * 0.82, s * 0.22, s * 0.11, 83],
    [s * 0.5, s * 0.32, s * 0.28, s * 0.12, s * 0.09, 97],
    [s * 0.5, s * 0.3, s * 0.72, s * 0.12, s * 0.09, 109],
  ];
  for (const [x0, y0, x1, y1, nl, seed] of twigs) {
    drawNeedleTwig(c, x0, y0, x1, y1, nl, seed, [142, 166, 134], [160, 182, 148], [176, 196, 158]);
  }
};

/** 256px slender apical conifer spire leader + ascending needle shoots. */
export const paintConiferSpire = (c: FloraCellCanvas): void => {
  const s = c.size;
  const shoots: readonly [number, number, number, number, number, number][] = [
    [s * 0.5, s * 0.96, s * 0.5, s * 0.04, s * 0.11, 131],
    [s * 0.5, s * 0.86, s * 0.2, s * 0.66, s * 0.12, 149],
    [s * 0.5, s * 0.84, s * 0.8, s * 0.64, s * 0.12, 167],
    [s * 0.5, s * 0.66, s * 0.24, s * 0.44, s * 0.105, 191],
    [s * 0.5, s * 0.64, s * 0.76, s * 0.42, s * 0.105, 211],
    [s * 0.5, s * 0.46, s * 0.3, s * 0.26, s * 0.09, 229],
    [s * 0.5, s * 0.44, s * 0.7, s * 0.24, s * 0.09, 241],
    [s * 0.5, s * 0.28, s * 0.38, s * 0.14, s * 0.075, 257],
    [s * 0.5, s * 0.26, s * 0.62, s * 0.14, s * 0.075, 269],
  ];
  for (const [x0, y0, x1, y1, nl, seed] of shoots) {
    drawNeedleTwig(c, x0, y0, x1, y1, nl, seed, [144, 168, 136], [162, 184, 150], [176, 196, 158]);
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

/** 256px broadleaf oak/maple cluster with calm cohesive mid-value leaves. */
export const paintBroadleafCluster = (c: FloraCellCanvas): void => {
  const s = c.size;
  const twigCol: FloraRgb = [114, 92, 72];
  drawTaperedStroke(c, s * 0.5, s * 0.94, s * 0.5, s * 0.22, -4, 0, 5, 1.8, twigCol, twigCol);
  drawTaperedStroke(c, s * 0.5, s * 0.68, s * 0.22, s * 0.42, 0, -4, 3.6, 1.2, twigCol, twigCol);
  drawTaperedStroke(c, s * 0.5, s * 0.62, s * 0.78, s * 0.36, 0, -4, 3.6, 1.2, twigCol, twigCol);
  for (let i = 0; i < 48; i += 1) {
    const u = 0.14 + 0.72 * hash1(i * 19 + 5);
    const v = 0.1 + 0.7 * hash1(i * 29 + 11);
    const dx = u - 0.5;
    const dy = v - 0.5;
    if (Math.hypot(dx, dy) > 0.45) continue;
    const ang = Math.atan2(dy - 0.12, dx) + (hash1(i * 37) - 0.5) * 0.9;
    const len = s * (0.13 + 0.065 * hash1(i * 43));
    const shade = 0.84 + 0.16 * (1 - v);
    const base: FloraRgb = [
      Math.round(142 * shade),
      Math.round(166 * shade),
      Math.round(134 * shade),
    ];
    const tip: FloraRgb = [
      Math.round(176 * shade),
      Math.round(196 * shade),
      Math.round(158 * shade),
    ];
    drawLeafBlade(c, u * s, v * s, ang, len, len * 0.54, base, tip);
  }
};

/** 256px airy birch spray with calm mid-value foliage. */
export const paintBirchSpray = (c: FloraCellCanvas): void => {
  const s = c.size;
  const bark: FloraRgb = [212, 206, 194];
  drawTaperedStroke(
    c,
    s * 0.5,
    s * 0.94,
    s * 0.46,
    s * 0.14,
    8,
    0,
    4.5,
    1.4,
    bark,
    [142, 128, 112],
  );
  drawTaperedStroke(
    c,
    s * 0.49,
    s * 0.64,
    s * 0.2,
    s * 0.32,
    -4,
    0,
    2.8,
    1,
    [142, 128, 112],
    [142, 128, 112],
  );
  drawTaperedStroke(
    c,
    s * 0.48,
    s * 0.54,
    s * 0.8,
    s * 0.26,
    4,
    0,
    2.8,
    1,
    [142, 128, 112],
    [142, 128, 112],
  );
  for (let i = 0; i < 32; i += 1) {
    const u = 0.16 + 0.68 * hash1(i * 31 + 3);
    const v = 0.1 + 0.66 * hash1(i * 41 + 9);
    if (Math.hypot(u - 0.5, v - 0.48) > 0.42) continue;
    const ang = -Math.PI * 0.5 + (hash1(i * 53) - 0.5) * 2.1;
    const len = s * (0.09 + 0.05 * hash1(i * 61));
    drawLeafBlade(c, u * s, v * s, ang, len, len * 0.62, [146, 168, 134], [178, 196, 158]);
  }
};

/** 256px arching pinnate palm frond with tapered lance leaflets. */
export const paintPalmFrond = (c: FloraCellCanvas): void => {
  const s = c.size;
  drawTaperedStroke(
    c,
    s * 0.5,
    s * 0.96,
    s * 0.5,
    s * 0.08,
    s * 0.08,
    0,
    6.5,
    1.8,
    [132, 152, 88],
    [186, 208, 128],
  );
  const pairs = 15;
  for (let i = 1; i <= pairs; i += 1) {
    const t = i / (pairs + 1);
    const inv = 1 - t;
    const bx = inv * inv * (s * 0.5) + 2 * inv * t * (s * 0.58) + t * t * (s * 0.5);
    const by = inv * inv * (s * 0.96) + 2 * inv * t * (s * 0.52) + t * t * (s * 0.08);
    const span = s * 0.34 * Math.sin(Math.pow(t, 0.72) * Math.PI);
    for (const side of [-1, 1] as const) {
      const ang = side < 0 ? -Math.PI * 0.76 - t * 0.25 : -Math.PI * 0.24 + t * 0.25;
      drawLeafBlade(c, bx, by, ang, span, span * 0.16, [136, 166, 98], [202, 228, 146]);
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
