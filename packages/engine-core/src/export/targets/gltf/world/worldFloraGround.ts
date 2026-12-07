import {
  drawArchBlade,
  drawBlossom,
  drawDisc,
  drawFernFrond,
  drawTaperedStroke,
  mixRgb,
  type FloraCellCanvas,
  type FloraRgb,
} from './worldFloraPaint';

export const GRASS_ROOT_RGB: FloraRgb = [210, 224, 196];
const GRASS_MID_RGB: FloraRgb = [232, 244, 216];
export const GRASS_TIP_RGB: FloraRgb = [248, 254, 236];
export const STEM_ROOT_RGB: FloraRgb = [74, 114, 52];
export const STEM_TIP_RGB: FloraRgb = [124, 168, 76];

const paintBladeCluster = (
  c: FloraCellCanvas,
  blades: readonly (readonly [number, number, number, number])[],
  rootRgb: FloraRgb,
  tipRgb: FloraRgb,
): void => {
  const inner = c.size - 2 * c.gutter;
  for (const [bx, h, lean, wFrac] of blades) {
    drawArchBlade(c, bx, h, lean, inner * wFrac, rootRgb, tipRgb);
  }
};

export const paintFern = (c: FloraCellCanvas): void => {
  const fronds: readonly [number, number, number, number, number][] = [
    [0.24, 0.62, -0.18, 0.11, 5],
    [0.36, 0.82, -0.12, 0.13, 6],
    [0.5, 0.92, 0.01, 0.14, 7],
    [0.64, 0.8, 0.14, 0.13, 6],
    [0.76, 0.6, 0.18, 0.11, 5],
  ];
  for (const [bx, h, lean, span, pairs] of fronds) {
    drawFernFrond(c, bx, h, lean, span, pairs, GRASS_ROOT_RGB, GRASS_TIP_RGB);
  }
};

export const paintCattailReeds = (c: FloraCellCanvas): void => {
  const inner = c.size - 2 * c.gutter;
  paintBladeCluster(
    c,
    [
      [0.14, 0.58, -0.07, 0.045],
      [0.24, 0.78, -0.08, 0.048],
      [0.38, 0.68, -0.03, 0.045],
      [0.52, 0.86, 0.02, 0.05],
      [0.66, 0.74, 0.06, 0.048],
      [0.78, 0.62, 0.09, 0.045],
      [0.86, 0.48, 0.06, 0.042],
    ],
    STEM_ROOT_RGB,
    STEM_TIP_RGB,
  );
  for (const [sx, h, lean] of [
    [0.32, 0.88, -0.04],
    [0.62, 0.94, 0.04],
  ] as const) {
    const [tx, ty] = drawArchBlade(c, sx, h, lean, inner * 0.03, STEM_ROOT_RGB, STEM_TIP_RGB);
    drawDisc(c, tx, ty + inner * 0.07, inner * 0.034, inner * 0.085, [108, 64, 36]);
    drawDisc(c, tx - inner * 0.008, ty + inner * 0.06, inner * 0.018, inner * 0.068, [144, 92, 54]);
    drawTaperedStroke(
      c,
      tx,
      ty,
      tx,
      ty - inner * 0.055,
      0,
      0,
      inner * 0.016,
      1.2,
      [154, 118, 72],
      [186, 152, 98],
    );
  }
};

export const paintTallGrass = (c: FloraCellCanvas): void =>
  paintBladeCluster(
    c,
    [
      [0.12, 0.68, -0.09, 0.055],
      [0.2, 0.84, -0.1, 0.058],
      [0.28, 0.62, -0.04, 0.052],
      [0.36, 0.92, -0.06, 0.062],
      [0.45, 0.78, 0.02, 0.058],
      [0.53, 0.96, 0.03, 0.062],
      [0.62, 0.86, 0.08, 0.058],
      [0.71, 0.72, 0.05, 0.055],
      [0.79, 0.82, 0.1, 0.058],
      [0.87, 0.58, 0.08, 0.05],
    ],
    GRASS_ROOT_RGB,
    GRASS_TIP_RGB,
  );

export const paintShortTuft = (c: FloraCellCanvas): void =>
  paintBladeCluster(
    c,
    [
      [0.12, 0.4, -0.07, 0.058],
      [0.22, 0.56, -0.08, 0.062],
      [0.32, 0.46, -0.03, 0.056],
      [0.42, 0.64, -0.02, 0.064],
      [0.52, 0.58, 0.03, 0.062],
      [0.62, 0.62, 0.05, 0.06],
      [0.72, 0.48, 0.07, 0.058],
      [0.82, 0.52, 0.08, 0.058],
      [0.89, 0.36, 0.06, 0.052],
    ],
    GRASS_ROOT_RGB,
    GRASS_TIP_RGB,
  );

export const paintCloverPatch = (c: FloraCellCanvas): void => {
  const inner = c.size - 2 * c.gutter;
  paintBladeCluster(
    c,
    [
      [0.14, 0.38, -0.06, 0.05],
      [0.3, 0.46, -0.04, 0.05],
      [0.5, 0.5, 0.01, 0.052],
      [0.7, 0.46, 0.05, 0.05],
      [0.86, 0.36, 0.06, 0.048],
    ],
    GRASS_ROOT_RGB,
    GRASS_TIP_RGB,
  );
  for (const [bx, h, lean, rad] of [
    [0.24, 0.56, -0.06, 0.062],
    [0.48, 0.68, -0.01, 0.07],
    [0.72, 0.58, 0.06, 0.062],
  ] as const) {
    const [tx, ty] = drawArchBlade(c, bx, h, lean, inner * 0.028, GRASS_ROOT_RGB, GRASS_MID_RGB);
    const r = inner * rad;
    for (const [dx, dy] of [
      [-0.58, 0.08],
      [0.58, 0.08],
      [0, -0.58],
    ] as const) {
      drawDisc(c, tx + dx * r, ty + dy * r, r * 0.62, r * 0.56, GRASS_MID_RGB);
      drawDisc(c, tx + dx * r * 1.08, ty + dy * r * 1.08, r * 0.38, r * 0.34, GRASS_TIP_RGB);
    }
    drawDisc(c, tx, ty, r * 0.24, r * 0.22, GRASS_ROOT_RGB);
  }
  const [fx, fy] = drawArchBlade(c, 0.56, 0.78, 0.04, inner * 0.024, GRASS_ROOT_RGB, GRASS_MID_RGB);
  drawDisc(c, fx, fy, inner * 0.046, inner * 0.04, [246, 244, 224]);
};

export const paintWildflower = (c: FloraCellCanvas, petal: FloraRgb, core: FloraRgb): void => {
  const inner = c.size - 2 * c.gutter;
  const hi = mixRgb(petal, [255, 255, 248], 0.32);
  paintBladeCluster(
    c,
    [
      [0.16, 0.44, -0.06, 0.048],
      [0.32, 0.52, -0.03, 0.048],
      [0.52, 0.48, 0.02, 0.048],
      [0.68, 0.5, 0.05, 0.048],
      [0.84, 0.42, 0.07, 0.046],
    ],
    STEM_ROOT_RGB,
    STEM_TIP_RGB,
  );
  for (const [bx, h, lean, rad, ang] of [
    [0.26, 0.72, -0.09, 0.086, 0.2],
    [0.5, 0.86, 0.01, 0.1, 0.6],
    [0.74, 0.7, 0.09, 0.084, 1.0],
  ] as const) {
    const [tx, ty] = drawArchBlade(c, bx, h, lean, inner * 0.032, STEM_ROOT_RGB, STEM_TIP_RGB);
    drawBlossom(c, tx, ty, 6, inner * rad, petal, hi, core, ang);
  }
};

export const paintMushroom = (c: FloraCellCanvas): void => {
  const inner = c.size - 2 * c.gutter;
  const yBot = c.size - c.gutter - 1;
  for (const [bx, h, rw, rh] of [
    [0.25, 0.34, 0.12, 0.075],
    [0.52, 0.52, 0.16, 0.1],
    [0.77, 0.3, 0.11, 0.07],
  ] as const) {
    const cx = c.gutter + inner * bx;
    const capY = yBot - inner * h;
    drawTaperedStroke(
      c,
      cx,
      yBot,
      cx,
      capY + inner * 0.02,
      0,
      0,
      inner * rw * 0.56,
      inner * rw * 0.36,
      [196, 184, 162],
      [230, 220, 200],
    );
    drawDisc(c, cx, capY, inner * rw, inner * rh, [170, 74, 46]);
    drawDisc(
      c,
      cx - inner * rw * 0.1,
      capY - inner * rh * 0.24,
      inner * rw * 0.78,
      inner * rh * 0.66,
      [198, 92, 56],
    );
    drawDisc(
      c,
      cx - inner * rw * 0.36,
      capY - inner * rh * 0.18,
      inner * rw * 0.16,
      inner * rh * 0.22,
      [244, 236, 218],
    );
    drawDisc(
      c,
      cx + inner * rw * 0.28,
      capY - inner * rh * 0.04,
      inner * rw * 0.14,
      inner * rh * 0.18,
      [244, 236, 218],
    );
  }
};

export const paintAridScrub = (c: FloraCellCanvas): void =>
  paintBladeCluster(
    c,
    [
      [0.18, 0.48, -0.12, 0.048],
      [0.32, 0.68, -0.1, 0.052],
      [0.44, 0.58, -0.04, 0.048],
      [0.52, 0.8, 0.02, 0.054],
      [0.64, 0.66, 0.09, 0.052],
      [0.78, 0.5, 0.12, 0.048],
    ],
    [136, 116, 76],
    [194, 180, 118],
  );

export const paintAlpineSedge = (c: FloraCellCanvas): void =>
  paintBladeCluster(
    c,
    [
      [0.14, 0.46, -0.1, 0.052],
      [0.26, 0.64, -0.09, 0.054],
      [0.38, 0.56, -0.04, 0.05],
      [0.5, 0.74, 0.01, 0.056],
      [0.62, 0.68, 0.06, 0.054],
      [0.74, 0.58, 0.1, 0.052],
      [0.86, 0.44, 0.09, 0.048],
    ],
    [188, 216, 194],
    [234, 248, 232],
  );

export const paintGlowFrond = (c: FloraCellCanvas): void => {
  const inner = c.size - 2 * c.gutter;
  for (const [bx, h, lean] of [
    [0.24, 0.68, -0.11],
    [0.44, 0.84, -0.03],
    [0.6, 0.88, 0.05],
    [0.78, 0.64, 0.11],
  ] as const) {
    const [tx, ty] = drawArchBlade(c, bx, h, lean, inner * 0.048, [68, 152, 140], [166, 244, 224]);
    drawDisc(c, tx, ty, inner * 0.034, inner * 0.034, [224, 255, 246]);
  }
};

export const paintMossyBoulder = (c: FloraCellCanvas): void => {
  const s = c.size;
  drawDisc(c, s * 0.5, s * 0.76, s * 0.34, s * 0.2, [104, 108, 114]);
  drawDisc(c, s * 0.42, s * 0.68, s * 0.22, s * 0.16, [122, 126, 132]);
  drawDisc(c, s * 0.44, s * 0.56, s * 0.2, s * 0.09, [88, 136, 58]);
  drawDisc(c, s * 0.56, s * 0.6, s * 0.16, s * 0.08, [102, 152, 68]);
};
