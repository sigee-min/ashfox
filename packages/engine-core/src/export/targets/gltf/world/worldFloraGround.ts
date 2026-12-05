import {
  drawDisc,
  drawTaperedStroke,
  type FloraCellCanvas,
  type FloraRgb,
} from './worldFloraPaint';

const mixRgb = (a: FloraRgb, b: FloraRgb, t: number): FloraRgb => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

const paintFernPinnae = (
  c: FloraCellCanvas,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  bx: number,
): void => {
  const s = c.size;
  const mx = (x0 + x1) * 0.5 + bx;
  const my = (y0 + y1) * 0.5;
  for (let k = 2; k <= 12; k += 1) {
    const t = k / 13;
    const inv = 1 - t;
    const px = (inv * inv * x0 + 2 * inv * t * mx + t * t * x1) * s;
    const py = (inv * inv * y0 + 2 * inv * t * my + t * t * y1) * s;
    const span = (1 - t * 0.68) * s * 0.11;
    const col = mixRgb([86, 134, 62], [148, 194, 96], t);
    drawTaperedStroke(c, px, py, px - span, py - span * 0.3, 0, 0, s * 0.028, s * 0.008, col, col);
    drawTaperedStroke(c, px, py, px + span, py - span * 0.3, 0, 0, s * 0.028, s * 0.008, col, col);
  }
};

export const paintFern = (c: FloraCellCanvas): void => {
  const s = c.size;
  const fronds: readonly [number, number, number, number, number][] = [
    [0.49, 0.95, 0.14, 0.24, -0.14],
    [0.5, 0.95, 0.5, 0.1, 0.02],
    [0.51, 0.95, 0.86, 0.26, 0.14],
    [0.48, 0.95, 0.24, 0.44, -0.09],
    [0.52, 0.95, 0.76, 0.46, 0.09],
  ];
  for (const [x0, y0, x1, y1, bx] of fronds) {
    drawTaperedStroke(
      c,
      x0 * s,
      y0 * s,
      x1 * s,
      y1 * s,
      bx * s,
      0,
      s * 0.026,
      s * 0.008,
      [74, 114, 56],
      [126, 174, 88],
    );
    paintFernPinnae(c, x0, y0, x1, y1, bx);
  }
};

export const paintCattailReeds = (c: FloraCellCanvas): void => {
  const s = c.size;
  for (const [x0, x1, y1, bx] of [
    [0.38, 0.14, 0.32, -0.1],
    [0.45, 0.28, 0.2, -0.06],
    [0.55, 0.72, 0.22, 0.06],
    [0.62, 0.86, 0.36, 0.1],
    [0.48, 0.42, 0.42, -0.04],
  ] as const) {
    drawTaperedStroke(
      c,
      x0 * s,
      s * 0.96,
      x1 * s,
      y1 * s,
      bx * s,
      0,
      s * 0.032,
      s * 0.006,
      [78, 118, 60],
      [136, 174, 92],
    );
  }
  for (const [sx, tx, ty] of [
    [0.44, 0.38, 0.12],
    [0.56, 0.62, 0.08],
  ] as const) {
    drawTaperedStroke(
      c,
      sx * s,
      s * 0.96,
      tx * s,
      ty * s,
      0,
      0,
      s * 0.022,
      s * 0.012,
      [88, 126, 62],
      [122, 158, 82],
    );
    drawTaperedStroke(
      c,
      tx * s,
      (ty + 0.16) * s,
      tx * s,
      (ty + 0.03) * s,
      0,
      0,
      s * 0.044,
      s * 0.04,
      [94, 58, 36],
      [124, 78, 48],
    );
  }
};

export const paintTallGrass = (c: FloraCellCanvas): void => {
  const s = c.size;
  const blades: readonly [number, number, number, number][] = [
    [0.34, 0.12, 0.32, -0.1],
    [0.4, 0.24, 0.16, -0.08],
    [0.46, 0.38, 0.08, -0.05],
    [0.5, 0.51, 0.06, 0.03],
    [0.55, 0.65, 0.14, 0.06],
    [0.6, 0.78, 0.26, 0.09],
    [0.66, 0.88, 0.4, 0.11],
    [0.43, 0.3, 0.46, -0.05],
    [0.57, 0.72, 0.48, 0.05],
  ];
  for (const [x0, x1, y1, bx] of blades) {
    drawTaperedStroke(
      c,
      x0 * s,
      s * 0.96,
      x1 * s,
      y1 * s,
      bx * s,
      0,
      s * 0.072,
      s * 0.014,
      [88, 132, 62],
      [158, 198, 108],
    );
  }
};

export const paintShortTuft = (c: FloraCellCanvas): void => {
  const s = c.size;
  for (const [x0, x1, y1, bx] of [
    [0.32, 0.15, 0.56, -0.06],
    [0.4, 0.28, 0.44, -0.04],
    [0.48, 0.46, 0.38, -0.01],
    [0.54, 0.59, 0.4, 0.03],
    [0.62, 0.74, 0.48, 0.06],
    [0.69, 0.85, 0.6, 0.08],
  ] as const) {
    drawTaperedStroke(
      c,
      x0 * s,
      s * 0.96,
      x1 * s,
      y1 * s,
      bx * s,
      0,
      s * 0.068,
      s * 0.014,
      [86, 128, 60],
      [148, 188, 102],
    );
  }
};

export const paintCloverPatch = (c: FloraCellCanvas): void => {
  const s = c.size;
  paintShortTuft(c);
  for (const [cx, cy, r] of [
    [0.32, 0.6, 0.06],
    [0.52, 0.5, 0.07],
    [0.68, 0.62, 0.06],
  ] as const) {
    drawTaperedStroke(
      c,
      s * 0.5,
      s * 0.96,
      cx * s,
      cy * s,
      0,
      0,
      s * 0.025,
      s * 0.012,
      [74, 112, 52],
      [116, 156, 78],
    );
    for (let k = 0; k < 3; k += 1) {
      const a = -Math.PI * 0.5 + (k - 1) * 2.1;
      drawDisc(
        c,
        (cx + Math.cos(a) * r * 0.7) * s,
        (cy + Math.sin(a) * r * 0.7) * s,
        r * s * 0.75,
        r * s * 0.65,
        [118, 162, 82],
      );
    }
  }
  drawDisc(c, s * 0.52, s * 0.42, s * 0.035, s * 0.035, [232, 226, 206]);
};

const paintBlossomHead = (
  c: FloraCellCanvas,
  cx: number,
  cy: number,
  r: number,
  petal: FloraRgb,
  core: FloraRgb,
): void => {
  for (let k = 0; k < 5; k += 1) {
    const a = (k / 5) * Math.PI * 2;
    drawDisc(
      c,
      cx + Math.cos(a) * r * 0.65,
      cy + Math.sin(a) * r * 0.65,
      r * 0.55,
      r * 0.55,
      petal,
    );
  }
  drawDisc(c, cx, cy, r * 0.42, r * 0.42, core);
};

export const paintWildflower = (c: FloraCellCanvas, petal: FloraRgb, core: FloraRgb): void => {
  const s = c.size;
  for (const [x0, x1, y1, bx] of [
    [0.38, 0.24, 0.34, -0.06],
    [0.49, 0.49, 0.22, 0.02],
    [0.6, 0.74, 0.36, 0.06],
  ] as const) {
    drawTaperedStroke(
      c,
      x0 * s,
      s * 0.96,
      x1 * s,
      y1 * s,
      bx * s,
      0,
      s * 0.036,
      s * 0.012,
      [76, 118, 56],
      [126, 174, 88],
    );
    paintBlossomHead(c, x1 * s, y1 * s, s * 0.072, petal, core);
  }
  drawTaperedStroke(
    c,
    s * 0.42,
    s * 0.96,
    s * 0.31,
    s * 0.62,
    -s * 0.04,
    0,
    s * 0.04,
    s * 0.01,
    [82, 128, 60],
    [134, 178, 94],
  );
  drawTaperedStroke(
    c,
    s * 0.56,
    s * 0.96,
    s * 0.68,
    s * 0.64,
    s * 0.04,
    0,
    s * 0.04,
    s * 0.01,
    [82, 128, 60],
    [134, 178, 94],
  );
};

export const paintMushroom = (c: FloraCellCanvas): void => {
  const s = c.size;
  for (const [cx, cy, rx, ry] of [
    [0.32, 0.66, 0.11, 0.065],
    [0.52, 0.52, 0.15, 0.09],
    [0.72, 0.7, 0.095, 0.055],
  ] as const) {
    drawTaperedStroke(
      c,
      cx * s,
      s * 0.95,
      cx * s,
      (cy + 0.03) * s,
      0,
      0,
      s * 0.06,
      s * 0.044,
      [186, 172, 148],
      [224, 214, 192],
    );
    drawDisc(c, cx * s, cy * s, rx * s, ry * s, [176, 88, 58]);
    drawDisc(c, (cx - rx * 0.35) * s, (cy - ry * 0.25) * s, s * 0.024, s * 0.02, [238, 228, 208]);
    drawDisc(c, (cx + rx * 0.3) * s, (cy - ry * 0.15) * s, s * 0.022, s * 0.018, [238, 228, 208]);
  }
};

export const paintAridScrub = (c: FloraCellCanvas): void => {
  const s = c.size;
  for (const [x0, x1, y1, bx] of [
    [0.44, 0.18, 0.4, -0.08],
    [0.47, 0.34, 0.28, -0.04],
    [0.5, 0.52, 0.22, 0.02],
    [0.53, 0.68, 0.3, 0.04],
    [0.56, 0.82, 0.46, 0.08],
  ] as const) {
    drawTaperedStroke(
      c,
      x0 * s,
      s * 0.96,
      x1 * s,
      y1 * s,
      bx * s,
      0,
      s * 0.046,
      s * 0.012,
      [118, 102, 72],
      [168, 160, 108],
    );
  }
};

export const paintAlpineSedge = (c: FloraCellCanvas): void => {
  const s = c.size;
  for (const [x0, x1, y1, bx] of [
    [0.38, 0.2, 0.46, -0.08],
    [0.44, 0.34, 0.34, -0.05],
    [0.5, 0.52, 0.3, 0.02],
    [0.56, 0.66, 0.38, 0.05],
    [0.62, 0.8, 0.5, 0.08],
  ] as const) {
    drawTaperedStroke(
      c,
      x0 * s,
      s * 0.96,
      x1 * s,
      y1 * s,
      bx * s,
      0,
      s * 0.048,
      s * 0.01,
      [82, 118, 92],
      [148, 184, 152],
    );
  }
};

export const paintGlowFrond = (c: FloraCellCanvas): void => {
  const s = c.size;
  for (const [x0, x1, y1, bx] of [
    [0.44, 0.24, 0.3, -0.09],
    [0.5, 0.5, 0.16, 0.02],
    [0.56, 0.76, 0.34, 0.09],
  ] as const) {
    drawTaperedStroke(
      c,
      x0 * s,
      s * 0.96,
      x1 * s,
      y1 * s,
      bx * s,
      0,
      s * 0.046,
      s * 0.016,
      [58, 134, 126],
      [136, 224, 206],
    );
    drawDisc(c, x1 * s, y1 * s, s * 0.045, s * 0.045, [208, 248, 238]);
  }
};

export const paintMossyBoulder = (c: FloraCellCanvas): void => {
  const s = c.size;
  drawDisc(c, s * 0.5, s * 0.74, s * 0.34, s * 0.22, [104, 108, 114]);
  drawDisc(c, s * 0.42, s * 0.66, s * 0.22, s * 0.18, [122, 126, 132]);
  drawDisc(c, s * 0.44, s * 0.54, s * 0.2, s * 0.1, [84, 118, 56]);
  drawDisc(c, s * 0.56, s * 0.58, s * 0.16, s * 0.08, [96, 132, 66]);
  for (const [x0, x1, y1] of [
    [0.36, 0.26, 0.42],
    [0.48, 0.52, 0.36],
    [0.62, 0.72, 0.44],
  ] as const) {
    drawTaperedStroke(
      c,
      x0 * s,
      s * 0.62,
      x1 * s,
      y1 * s,
      0,
      0,
      s * 0.032,
      s * 0.008,
      [78, 114, 52],
      [126, 166, 84],
    );
  }
};
