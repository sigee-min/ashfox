import { GRASS_MID_RGB, GRASS_ROOT_RGB, GRASS_TIP_RGB, mixRgb } from './worldFloraGround';
import {
  drawPixelBlade,
  paintPixelGrid,
  type FloraCellCanvas,
  type FloraRgb,
} from './worldFloraPaint';

export const paintDoubleTallGrass = (c: FloraCellCanvas): void => {
  paintPixelGrid(c, 16, 32, (px) => {
    const blades: readonly [number, number, number, number][] = [
      [1, 14, 0, 1],
      [3, 21, -1, 1],
      [5, 27, -1, 1],
      [7, 30, 0, 1],
      [9, 17, 0, 1],
      [10, 29, 1, 1],
      [12, 23, 1, 1],
      [14, 15, 0, 1],
    ];
    for (const [bx, h, lean, w] of blades) {
      drawPixelBlade(px, bx, 32, h, lean, w, GRASS_ROOT_RGB, GRASS_TIP_RGB);
    }
    for (const [sx, sy] of [
      [4, 4],
      [7, 2],
      [11, 3],
    ] as const) {
      px(sx, sy, [242, 246, 208]);
    }
  });
};

export const paintGiantFern = (c: FloraCellCanvas): void => {
  paintPixelGrid(c, 16, 32, (px) => {
    const fronds: readonly [number, number, number, number][] = [
      [1, 16, -1, 1],
      [4, 24, -2, 1],
      [7, 29, 0, 2],
      [11, 25, 2, 1],
      [14, 15, 1, 1],
    ];
    for (const [bx, h, lean, w] of fronds) {
      drawPixelBlade(px, bx, 32, h, lean, w, GRASS_ROOT_RGB, GRASS_TIP_RGB);
      for (let i = 5; i < h - 3; i += 3) {
        const t = i / h;
        const x = Math.round(bx + lean * t * t);
        const y = 31 - i;
        const col = mixRgb(GRASS_MID_RGB, GRASS_TIP_RGB, t);
        px(x - 1, y, col);
        px(x + w, y, col);
      }
    }
  });
};

const paintLupineSpike = (
  px: (x: number, y: number, rgb: FloraRgb) => void,
  bx: number,
  h: number,
  lean: number,
): void => {
  drawPixelBlade(px, bx, 32, h, lean, 1, GRASS_ROOT_RGB, GRASS_MID_RGB);
  for (let k = 0; k < 7; k += 1) {
    const py = 31 - h + k;
    const pxX = bx + (k < 3 ? lean : 0);
    const col = mixRgb([210, 180, 248], [126, 94, 210], k / 6);
    px(pxX, py, col);
    if (k >= 2 && k <= 5) {
      px(pxX - 1, py, col);
      px(pxX + 1, py, col);
    }
  }
};

export const paintTallLupine = (c: FloraCellCanvas): void => {
  paintPixelGrid(c, 16, 32, (px) => {
    for (const [bx, h] of [
      [2, 12],
      [5, 14],
      [10, 14],
      [13, 11],
    ] as const) {
      drawPixelBlade(px, bx, 32, h, 0, 1, GRASS_ROOT_RGB, GRASS_MID_RGB);
    }
    for (const [bx, h, lean] of [
      [4, 25, -1],
      [8, 29, 0],
      [12, 24, 1],
    ] as const) {
      paintLupineSpike(px, bx, h, lean);
    }
  });
};

const paintBoldPixelFlower = (c: FloraCellCanvas, petal: FloraRgb, core: FloraRgb): void => {
  paintPixelGrid(c, 16, 16, (px) => {
    for (const [bx, h] of [
      [1, 6],
      [4, 8],
      [7, 7],
      [11, 8],
      [14, 6],
    ] as const) {
      drawPixelBlade(px, bx, 16, h, 0, 1, GRASS_ROOT_RGB, GRASS_MID_RGB);
    }
    for (const [bx, h, lean] of [
      [4, 12, -1],
      [8, 14, 0],
      [12, 11, 1],
    ] as const) {
      drawPixelBlade(px, bx, 16, h, lean, 1, GRASS_ROOT_RGB, GRASS_MID_RGB);
      const hx = bx + lean;
      const hy = 15 - h;
      px(hx, hy - 1, petal);
      px(hx - 1, hy, petal);
      px(hx + 1, hy, petal);
      px(hx, hy + 1, petal);
      px(hx, hy, core);
    }
  });
};

export const paintPoppy = (c: FloraCellCanvas): void =>
  paintBoldPixelFlower(c, [224, 56, 46], [42, 22, 20]);

export const paintDandelion = (c: FloraCellCanvas): void =>
  paintBoldPixelFlower(c, [246, 204, 52], [216, 148, 28]);

export const paintCornflower = (c: FloraCellCanvas): void =>
  paintBoldPixelFlower(c, [84, 138, 234], [240, 226, 146]);

export const paintDaisy = (c: FloraCellCanvas): void =>
  paintBoldPixelFlower(c, [246, 246, 238], [234, 188, 54]);
