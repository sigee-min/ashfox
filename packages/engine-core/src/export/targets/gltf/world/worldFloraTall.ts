import { GRASS_ROOT_RGB, GRASS_TIP_RGB, STEM_ROOT_RGB, STEM_TIP_RGB } from './worldFloraGround';
import {
  drawArchBlade,
  drawBlossom,
  drawDisc,
  drawFernFrond,
  mixRgb,
  type FloraCellCanvas,
  type FloraRgb,
} from './worldFloraPaint';

export const paintDoubleTallGrass = (c: FloraCellCanvas): void => {
  const inner = c.size - 2 * c.gutter;
  const blades: readonly [number, number, number, number][] = [
    [0.12, 0.56, -0.09, 0.052],
    [0.2, 0.76, -0.11, 0.055],
    [0.3, 0.88, -0.09, 0.056],
    [0.42, 0.94, -0.03, 0.06],
    [0.52, 0.68, 0.02, 0.052],
    [0.58, 0.92, 0.05, 0.058],
    [0.7, 0.84, 0.1, 0.056],
    [0.8, 0.7, 0.11, 0.052],
    [0.88, 0.52, 0.08, 0.048],
  ];
  for (const [bx, h, lean, wFrac] of blades) {
    const [tx, ty] = drawArchBlade(c, bx, h, lean, inner * wFrac, GRASS_ROOT_RGB, GRASS_TIP_RGB);
    if (h >= 0.86) {
      drawDisc(c, tx, ty + inner * 0.025, inner * 0.02, inner * 0.048, [242, 246, 206]);
    }
  }
};

export const paintGiantFern = (c: FloraCellCanvas): void => {
  const fronds: readonly [number, number, number, number, number][] = [
    [0.2, 0.64, -0.18, 0.12, 6],
    [0.34, 0.84, -0.14, 0.14, 8],
    [0.5, 0.95, 0.01, 0.15, 9],
    [0.66, 0.84, 0.15, 0.14, 8],
    [0.8, 0.62, 0.18, 0.12, 6],
  ];
  for (const [bx, h, lean, span, pairs] of fronds) {
    drawFernFrond(c, bx, h, lean, span, pairs, GRASS_ROOT_RGB, GRASS_TIP_RGB);
  }
};

const paintLupineSpike = (c: FloraCellCanvas, bx: number, h: number, lean: number): void => {
  const inner = c.size - 2 * c.gutter;
  const [tx, ty] = drawArchBlade(c, bx, h, lean, inner * 0.036, STEM_ROOT_RGB, STEM_TIP_RGB);
  for (let k = 0; k < 8; k += 1) {
    const f = k / 7;
    const py = ty + f * inner * 0.28;
    const spread = inner * (0.016 + 0.034 * Math.sin(Math.pow(f, 0.7) * Math.PI));
    const col = mixRgb([214, 184, 250], [116, 84, 204], f);
    drawDisc(c, tx, py, inner * 0.026, inner * 0.022, col);
    if (k >= 1 && k <= 6) {
      drawDisc(c, tx - spread, py + inner * 0.006, inner * 0.024, inner * 0.02, col);
      drawDisc(c, tx + spread, py + inner * 0.006, inner * 0.024, inner * 0.02, col);
    }
  }
};

export const paintTallLupine = (c: FloraCellCanvas): void => {
  const inner = c.size - 2 * c.gutter;
  for (const [bx, h, lean] of [
    [0.16, 0.42, -0.07],
    [0.34, 0.48, -0.03],
    [0.66, 0.48, 0.03],
    [0.84, 0.4, 0.07],
  ] as const) {
    drawArchBlade(c, bx, h, lean, inner * 0.048, STEM_ROOT_RGB, STEM_TIP_RGB);
  }
  paintLupineSpike(c, 0.28, 0.8, -0.07);
  paintLupineSpike(c, 0.5, 0.92, 0.01);
  paintLupineSpike(c, 0.72, 0.78, 0.07);
};

const paintBoldBotanicalFlower = (
  c: FloraCellCanvas,
  petal: FloraRgb,
  core: FloraRgb,
  petals: number,
): void => {
  const inner = c.size - 2 * c.gutter;
  const hi = mixRgb(petal, [255, 255, 248], 0.28);
  for (const [bx, h, lean] of [
    [0.14, 0.46, -0.07],
    [0.32, 0.54, -0.04],
    [0.5, 0.5, 0.01],
    [0.68, 0.54, 0.04],
    [0.86, 0.44, 0.07],
  ] as const) {
    drawArchBlade(c, bx, h, lean, inner * 0.048, STEM_ROOT_RGB, STEM_TIP_RGB);
  }
  for (const [bx, h, lean, rad, ang] of [
    [0.24, 0.74, -0.09, 0.095, 0.15],
    [0.5, 0.87, 0.01, 0.11, 0.5],
    [0.76, 0.7, 0.09, 0.09, 0.9],
  ] as const) {
    const [tx, ty] = drawArchBlade(c, bx, h, lean, inner * 0.032, STEM_ROOT_RGB, STEM_TIP_RGB);
    drawBlossom(c, tx, ty, petals, inner * rad, petal, hi, core, ang);
  }
};

export const paintPoppy = (c: FloraCellCanvas): void =>
  paintBoldBotanicalFlower(c, [224, 52, 42], [38, 20, 18], 5);

export const paintDandelion = (c: FloraCellCanvas): void =>
  paintBoldBotanicalFlower(c, [246, 204, 48], [216, 146, 24], 8);

export const paintCornflower = (c: FloraCellCanvas): void =>
  paintBoldBotanicalFlower(c, [78, 134, 236], [240, 226, 146], 7);

export const paintDaisy = (c: FloraCellCanvas): void =>
  paintBoldBotanicalFlower(c, [246, 246, 238], [234, 188, 48], 8);
