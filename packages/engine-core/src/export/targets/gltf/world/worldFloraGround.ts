import {
  drawDisc,
  drawPixelBlade,
  paintPixelGrid,
  type FloraCellCanvas,
  type FloraRgb,
} from './worldFloraPaint';

export const mixRgb = (a: FloraRgb, b: FloraRgb, t: number): FloraRgb => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

export const GRASS_ROOT_RGB: FloraRgb = [226, 236, 212];
export const GRASS_MID_RGB: FloraRgb = [238, 246, 222];
export const GRASS_TIP_RGB: FloraRgb = [248, 252, 232];

const paintGridTuft = (
  c: FloraCellCanvas,
  gridW: number,
  gridH: number,
  blades: readonly (readonly [number, number, number, number])[],
  rootRgb: FloraRgb,
  tipRgb: FloraRgb,
): void => {
  paintPixelGrid(c, gridW, gridH, (px) => {
    for (const [bx, h, lean, w] of blades) {
      drawPixelBlade(px, bx, gridH, h, lean, w, rootRgb, tipRgb);
    }
  });
};

export const paintFern = (c: FloraCellCanvas): void => {
  paintPixelGrid(c, 16, 16, (px) => {
    const fronds: readonly [number, number, number, number][] = [
      [1, 8, -1, 1],
      [4, 12, -2, 1],
      [7, 15, 0, 2],
      [10, 14, 1, 1],
      [13, 10, 1, 1],
    ];
    for (const [bx, h, lean, w] of fronds) {
      drawPixelBlade(px, bx, 16, h, lean, w, GRASS_ROOT_RGB, GRASS_TIP_RGB);
      for (let i = 3; i < h - 1; i += 2) {
        const t = i / h;
        const x = Math.round(bx + lean * t * t);
        const y = 15 - i;
        const col = mixRgb(GRASS_MID_RGB, GRASS_TIP_RGB, t);
        px(x - 1, y, col);
        px(x + w, y, col);
      }
    }
  });
};

export const paintCattailReeds = (c: FloraCellCanvas): void => {
  paintPixelGrid(c, 16, 32, (px) => {
    const blades: readonly [number, number, number, number][] = [
      [1, 16, 0, 1],
      [3, 22, -1, 1],
      [5, 19, 0, 1],
      [8, 25, 0, 1],
      [10, 21, 1, 1],
      [12, 18, 1, 1],
      [14, 14, 0, 1],
    ];
    for (const [bx, h, lean, w] of blades) {
      drawPixelBlade(px, bx, 32, h, lean, w, GRASS_ROOT_RGB, GRASS_TIP_RGB);
    }
    for (const [cx, topY] of [
      [4, 3],
      [11, 2],
    ] as const) {
      for (let y = topY; y < topY + 5; y += 1) {
        px(cx, y, y === topY ? [146, 94, 58] : [114, 70, 42]);
      }
    }
  });
};

export const paintTallGrass = (c: FloraCellCanvas): void =>
  paintGridTuft(
    c,
    16,
    16,
    [
      [1, 13, 0, 1],
      [3, 15, -1, 1],
      [5, 11, 0, 1],
      [7, 16, 0, 1],
      [9, 14, 1, 1],
      [11, 15, 0, 1],
      [13, 12, 1, 1],
      [14, 9, 0, 1],
    ],
    GRASS_ROOT_RGB,
    GRASS_TIP_RGB,
  );

export const paintShortTuft = (c: FloraCellCanvas): void =>
  paintGridTuft(
    c,
    16,
    16,
    [
      [1, 6, 0, 1],
      [3, 9, -1, 1],
      [5, 7, 0, 1],
      [7, 10, 0, 1],
      [9, 8, 1, 1],
      [11, 9, 0, 1],
      [13, 7, 1, 1],
      [14, 5, 0, 1],
    ],
    GRASS_ROOT_RGB,
    GRASS_TIP_RGB,
  );

export const paintCloverPatch = (c: FloraCellCanvas): void => {
  paintPixelGrid(c, 16, 16, (px) => {
    for (const [bx, h, lean] of [
      [1, 6, 0],
      [4, 8, -1],
      [7, 9, 0],
      [10, 8, 1],
      [13, 6, 0],
    ] as const) {
      drawPixelBlade(px, bx, 16, h, lean, 1, GRASS_ROOT_RGB, GRASS_TIP_RGB);
    }
    for (const [cx, cy] of [
      [4, 9],
      [8, 7],
      [12, 10],
    ] as const) {
      px(cx, cy - 1, GRASS_TIP_RGB);
      px(cx - 1, cy, GRASS_MID_RGB);
      px(cx + 1, cy, GRASS_MID_RGB);
      px(cx, cy, GRASS_ROOT_RGB);
    }
    px(8, 6, [246, 244, 228]);
  });
};

export const paintWildflower = (c: FloraCellCanvas, petal: FloraRgb, core: FloraRgb): void => {
  paintPixelGrid(c, 16, 16, (px) => {
    for (const [bx, h] of [
      [2, 6],
      [5, 8],
      [10, 7],
      [13, 6],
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

export const paintMushroom = (c: FloraCellCanvas): void => {
  paintPixelGrid(c, 16, 16, (px) => {
    for (const [cx, cy, rw] of [
      [4, 11, 2],
      [8, 8, 2],
      [12, 12, 2],
    ] as const) {
      for (let y = cy + 1; y < 16; y += 1) px(cx, y, [212, 202, 182]);
      for (let dx = -rw; dx <= rw; dx += 1) {
        px(cx + dx, cy, [174, 86, 54]);
        if (Math.abs(dx) < rw) px(cx + dx, cy - 1, [196, 98, 62]);
      }
      px(cx - 1, cy - 1, [242, 234, 216]);
      px(cx + 1, cy, [242, 234, 216]);
    }
  });
};

export const paintAridScrub = (c: FloraCellCanvas): void =>
  paintGridTuft(
    c,
    16,
    16,
    [
      [2, 7, -1, 1],
      [5, 11, -1, 1],
      [8, 13, 0, 1],
      [11, 10, 1, 1],
      [13, 7, 1, 1],
    ],
    [138, 120, 82],
    [186, 174, 114],
  );

export const paintAlpineSedge = (c: FloraCellCanvas): void =>
  paintGridTuft(
    c,
    16,
    16,
    [
      [1, 7, -1, 1],
      [4, 10, -1, 1],
      [7, 12, 0, 1],
      [10, 11, 1, 1],
      [13, 8, 1, 1],
    ],
    [194, 218, 198],
    [230, 246, 228],
  );

export const paintGlowFrond = (c: FloraCellCanvas): void => {
  paintPixelGrid(c, 16, 16, (px) => {
    for (const [bx, h, lean] of [
      [4, 11, -1],
      [8, 14, 0],
      [12, 10, 1],
    ] as const) {
      drawPixelBlade(px, bx, 16, h, lean, 1, [74, 160, 148], [164, 242, 224]);
      px(bx + lean, 15 - h, [224, 255, 248]);
    }
  });
};

export const paintMossyBoulder = (c: FloraCellCanvas): void => {
  const s = c.size;
  drawDisc(c, s * 0.5, s * 0.74, s * 0.34, s * 0.22, [104, 108, 114]);
  drawDisc(c, s * 0.42, s * 0.66, s * 0.22, s * 0.18, [122, 126, 132]);
  drawDisc(c, s * 0.44, s * 0.54, s * 0.2, s * 0.1, [88, 136, 58]);
  drawDisc(c, s * 0.56, s * 0.58, s * 0.16, s * 0.08, [102, 152, 68]);
};
