import { createLazyValue } from '../../../../lazy';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';

const FLORA_ATLAS_PX = 256;
const FLORA_CELL_PX = 64;
const FLORA_GRID_COLS = 4;
const FLORA_GUTTER_PX = 2;

const FLORA_CELL_IDS = [
  'tall_grass',
  'short_tuft',
  'fern',
  'cattail_reeds',
  'wildflower_warm',
  'wildflower_cool',
  'mushroom',
  'arid_scrub',
  'alpine_sedge',
  'glow_frond',
] as const;

export type FloraCellId = (typeof FLORA_CELL_IDS)[number];

type Rgb = readonly [number, number, number];

const CELL_MARGIN = FLORA_GUTTER_PX;
const CELL_MAX = FLORA_CELL_PX - FLORA_GUTTER_PX;

const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [
  Math.round(a[0] + (b[0] - a[0]) * t),
  Math.round(a[1] + (b[1] - a[1]) * t),
  Math.round(a[2] + (b[2] - a[2]) * t),
];

const setCellPx = (cell: Uint8Array, x: number, y: number, rgb: Rgb): void => {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < CELL_MARGIN || ix >= CELL_MAX || iy < CELL_MARGIN || iy >= CELL_MAX) return;
  const off = (iy * FLORA_CELL_PX + ix) * 4;
  cell[off] = rgb[0];
  cell[off + 1] = rgb[1];
  cell[off + 2] = rgb[2];
  cell[off + 3] = 255;
};

const drawDisc = (
  cell: Uint8Array,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rgb: Rgb,
): void => {
  const x0 = Math.floor(cx - rx);
  const x1 = Math.ceil(cx + rx);
  const y0 = Math.floor(cy - ry);
  const y1 = Math.ceil(cy + ry);
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const dx = (x - cx) / Math.max(0.5, rx);
      const dy = (y - cy) / Math.max(0.5, ry);
      if (dx * dx + dy * dy <= 1) setCellPx(cell, x, y, rgb);
    }
  }
};

const drawBlade = (
  cell: Uint8Array,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  bendX: number,
  wBase: number,
  wTip: number,
  cBase: Rgb,
  cTip: Rgb,
): void => {
  const steps = 64;
  const mx = (x0 + x1) * 0.5 + bendX;
  const my = (y0 + y1) * 0.5;
  for (let i = 0; i <= steps; i += 1) {
    const t = i / steps;
    const inv = 1 - t;
    const px = inv * inv * x0 + 2 * inv * t * mx + t * t * x1;
    const py = inv * inv * y0 + 2 * inv * t * my + t * t * y1;
    const hw = (wBase + (wTip - wBase) * t) * 0.5;
    const rgb = mixRgb(cBase, cTip, t);
    for (let dx = -Math.ceil(hw); dx <= Math.ceil(hw); dx += 1) {
      if (Math.abs(dx) <= hw + 0.15) setCellPx(cell, px + dx, py, rgb);
    }
  }
};

const drawBlossom = (
  cell: Uint8Array,
  cx: number,
  cy: number,
  r: number,
  petal: Rgb,
  core: Rgb,
): void => {
  for (let k = 0; k < 5; k += 1) {
    const a = (k / 5) * Math.PI * 2;
    drawDisc(
      cell,
      cx + Math.cos(a) * r * 0.65,
      cy + Math.sin(a) * r * 0.65,
      r * 0.55,
      r * 0.55,
      petal,
    );
  }
  drawDisc(cell, cx, cy, Math.max(1.2, r * 0.45), Math.max(1.2, r * 0.45), core);
};

const paintTallGrass = (c: Uint8Array): void => {
  const blades: readonly [number, number, number, number, number][] = [
    [22, 61, 8, 22, -6],
    [26, 61, 16, 12, -5],
    [30, 61, 25, 6, -3],
    [32, 61, 33, 4, 2],
    [35, 61, 41, 10, 4],
    [38, 61, 50, 18, 6],
    [42, 61, 56, 28, 7],
    [28, 61, 20, 32, -3],
    [36, 61, 45, 34, 3],
  ];
  for (const [x0, y0, x1, y1, bend] of blades) {
    drawBlade(c, x0, y0, x1, y1, bend, 4.2, 0.8, [96, 152, 74], [186, 232, 132]);
  }
};

const paintShortTuft = (c: Uint8Array): void => {
  const blades: readonly [number, number, number, number, number][] = [
    [20, 61, 10, 38, -4],
    [25, 61, 18, 30, -3],
    [30, 61, 29, 26, -1],
    [34, 61, 37, 27, 2],
    [39, 61, 47, 32, 4],
    [44, 61, 54, 40, 5],
  ];
  for (const [x0, y0, x1, y1, bend] of blades) {
    drawBlade(c, x0, y0, x1, y1, bend, 3.6, 1.0, [92, 148, 72], [164, 218, 118]);
  }
  drawDisc(c, 22, 39, 3.4, 2.8, [132, 204, 108]);
  drawDisc(c, 41, 37, 3.4, 2.8, [142, 212, 116]);
  drawDisc(c, 32, 32, 3.6, 3.0, [152, 222, 124]);
};

const paintFern = (c: Uint8Array): void => {
  const fronds: readonly [number, number, number, number, number][] = [
    [31, 61, 11, 20, -8],
    [32, 61, 32, 10, 1],
    [33, 61, 53, 22, 8],
  ];
  for (const [x0, y0, x1, y1, bend] of fronds) {
    drawBlade(c, x0, y0, x1, y1, bend, 3.0, 1.0, [78, 138, 66], [148, 212, 112]);
    for (let k = 2; k <= 8; k += 1) {
      const t = k / 9;
      const inv = 1 - t;
      const mx = (x0 + x1) * 0.5 + bend;
      const my = (y0 + y1) * 0.5;
      const px = inv * inv * x0 + 2 * inv * t * mx + t * t * x1;
      const py = inv * inv * y0 + 2 * inv * t * my + t * t * y1;
      const span = (1 - t * 0.65) * 9;
      const col = mixRgb([94, 166, 76], [176, 228, 128], t);
      drawBlade(c, px, py, px - span, py - 3, 0, 2.4, 0.6, col, col);
      drawBlade(c, px, py, px + span, py - 3, 0, 2.4, 0.6, col, col);
    }
  }
};

const paintCattailReeds = (c: Uint8Array): void => {
  const leaves: readonly [number, number, number, number, number][] = [
    [24, 61, 10, 22, -7],
    [29, 61, 21, 14, -4],
    [35, 61, 44, 16, 4],
    [40, 61, 54, 26, 7],
  ];
  for (const [x0, y0, x1, y1, bend] of leaves) {
    drawBlade(c, x0, y0, x1, y1, bend, 3.2, 0.7, [84, 136, 68], [154, 198, 102]);
  }
  for (const [sx, tx, ty] of [
    [28, 24, 9],
    [36, 39, 6],
  ] as const) {
    drawBlade(c, sx, 61, tx, ty, 0, 2.4, 1.4, [96, 142, 70], [136, 178, 92]);
    drawBlade(c, tx, ty + 10, tx, ty + 2, 0, 4.8, 4.4, [104, 64, 38], [132, 84, 52]);
  }
};

const paintWildflower = (c: Uint8Array, petal: Rgb, core: Rgb): void => {
  for (const [x0, x1, y1, bend] of [
    [24, 15, 22, -4],
    [31, 31, 15, 1],
    [38, 47, 24, 4],
  ] as const) {
    drawBlade(c, x0, 61, x1, y1, bend, 2.8, 1.0, [86, 146, 68], [148, 206, 106]);
    drawBlossom(c, x1, y1, 5.2, petal, core);
  }
  drawBlade(c, 27, 61, 20, 40, -3, 3.0, 0.8, [94, 156, 72], [162, 216, 118]);
  drawBlade(c, 35, 61, 43, 42, 3, 3.0, 0.8, [94, 156, 72], [162, 216, 118]);
};

const paintMushroom = (c: Uint8Array): void => {
  const clusters: readonly [number, number, number, number][] = [
    [21, 43, 7, 4],
    [33, 34, 10, 6],
    [45, 46, 6, 3.5],
  ];
  for (const [cx, cy, rx, ry] of clusters) {
    drawBlade(c, cx, 61, cx, cy + 2, 0, 4.4, 3.4, [196, 182, 154], [234, 224, 198]);
    drawDisc(c, cx, cy, rx, ry, [198, 98, 66]);
    drawDisc(c, cx - rx * 0.35, cy - ry * 0.25, 1.5, 1.2, [246, 236, 216]);
    drawDisc(c, cx + rx * 0.3, cy - ry * 0.15, 1.4, 1.1, [246, 236, 216]);
  }
};

const paintAridScrub = (c: Uint8Array): void => {
  const stems: readonly [number, number, number, number, number][] = [
    [28, 61, 12, 26, -6],
    [30, 61, 22, 18, -3],
    [32, 61, 33, 14, 1],
    [34, 61, 43, 20, 3],
    [36, 61, 52, 30, 6],
  ];
  for (const [x0, y0, x1, y1, bend] of stems) {
    drawBlade(c, x0, y0, x1, y1, bend, 3.4, 1.0, [132, 114, 78], [186, 178, 118]);
  }
};

const paintAlpineSedge = (c: Uint8Array): void => {
  const blades: readonly [number, number, number, number, number][] = [
    [24, 61, 13, 30, -5],
    [28, 61, 22, 22, -3],
    [32, 61, 33, 19, 1],
    [36, 61, 42, 24, 3],
    [40, 61, 51, 32, 5],
  ];
  for (const [x0, y0, x1, y1, bend] of blades) {
    drawBlade(c, x0, y0, x1, y1, bend, 3.4, 0.8, [96, 138, 108], [174, 214, 182]);
  }
};

const paintGlowFrond = (c: Uint8Array): void => {
  for (const [x0, x1, y1, bend] of [
    [28, 16, 20, -6],
    [32, 32, 10, 1],
    [36, 48, 22, 6],
  ] as const) {
    drawBlade(c, x0, 61, x1, y1, bend, 3.4, 1.4, [66, 152, 144], [146, 248, 232]);
    drawDisc(c, x1, y1, 3.2, 3.2, [218, 255, 248]);
  }
};

const CELL_PAINTERS: Readonly<Record<FloraCellId, (cell: Uint8Array) => void>> = {
  tall_grass: paintTallGrass,
  short_tuft: paintShortTuft,
  fern: paintFern,
  cattail_reeds: paintCattailReeds,
  wildflower_warm: (c) => paintWildflower(c, [252, 198, 76], [244, 118, 56]),
  wildflower_cool: (c) => paintWildflower(c, [186, 206, 255], [248, 238, 148]),
  mushroom: paintMushroom,
  arid_scrub: paintAridScrub,
  alpine_sedge: paintAlpineSedge,
  glow_frond: paintGlowFrond,
};

const CARDINAL_OFFSETS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
];

const hasColorSample = (snap: Uint8Array, off: number): boolean =>
  snap[off + 3]! > 0 || snap[off]! > 0 || snap[off + 1]! > 0 || snap[off + 2]! > 0;

const averageNeighborRgb = (snap: Uint8Array, x: number, y: number, w: number): Rgb | null => {
  let [sr, sg, sb, count] = [0, 0, 0, 0];
  for (const [dx, dy] of CARDINAL_OFFSETS) {
    const [nx, ny] = [x + dx, y + dy];
    if (nx < 0 || nx >= w || ny < 0 || ny >= w) continue;
    const nOff = (ny * w + nx) * 4;
    if (!hasColorSample(snap, nOff)) continue;
    sr += snap[nOff]!;
    sg += snap[nOff + 1]!;
    sb += snap[nOff + 2]!;
    count += 1;
  }
  return count > 0
    ? [Math.round(sr / count), Math.round(sg / count), Math.round(sb / count)]
    : null;
};

const bleedCellPass = (cell: Uint8Array, w: number): void => {
  const snap = cell.slice();
  for (let y = 0; y < w; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const off = (y * w + x) * 4;
      if (snap[off + 3]! > 0) continue;
      const rgb = averageNeighborRgb(snap, x, y, w);
      if (!rgb) continue;
      cell[off] = rgb[0];
      cell[off + 1] = rgb[1];
      cell[off + 2] = rgb[2];
    }
  }
};

/** Bleeds foreground RGB into nearby transparent pixels so alpha cutouts never show dark edges. */
const bleedCellRgb = (cell: Uint8Array): void => {
  for (let pass = 0; pass < 3; pass += 1) bleedCellPass(cell, FLORA_CELL_PX);
};

const getFloraAtlasPng = createLazyValue<Uint8Array>(() => {
  const rgba = new Uint8Array(FLORA_ATLAS_PX * FLORA_ATLAS_PX * 4);
  FLORA_CELL_IDS.forEach((id, idx) => {
    const cell = new Uint8Array(FLORA_CELL_PX * FLORA_CELL_PX * 4);
    CELL_PAINTERS[id](cell);
    bleedCellRgb(cell);
    const col = idx % FLORA_GRID_COLS;
    const row = Math.floor(idx / FLORA_GRID_COLS);
    const ox = col * FLORA_CELL_PX;
    const oy = row * FLORA_CELL_PX;
    for (let y = 0; y < FLORA_CELL_PX; y += 1) {
      const srcOff = y * FLORA_CELL_PX * 4;
      const dstOff = ((oy + y) * FLORA_ATLAS_PX + ox) * 4;
      rgba.set(cell.subarray(srcOff, srcOff + FLORA_CELL_PX * 4), dstOff);
    }
  });
  return encodeCanonicalPng(createCanonicalTextureRaster(FLORA_ATLAS_PX, FLORA_ATLAS_PX, rgba));
});

/** Procedural 256x256 RGBA alpha-cutout flora atlas PNG (`chunks/textures/flora_base.png`). */
export const buildFloraAtlasPng = (): Uint8Array => getFloraAtlasPng();

const FLORA_CELL_UVS: Readonly<Record<FloraCellId, readonly [number, number, number, number]>> =
  Object.fromEntries(
    FLORA_CELL_IDS.map((id, idx) => {
      const col = idx % FLORA_GRID_COLS;
      const row = Math.floor(idx / FLORA_GRID_COLS);
      const u0 = (col * FLORA_CELL_PX + FLORA_GUTTER_PX) / FLORA_ATLAS_PX;
      const v0 = (row * FLORA_CELL_PX + FLORA_GUTTER_PX) / FLORA_ATLAS_PX;
      const u1 = ((col + 1) * FLORA_CELL_PX - FLORA_GUTTER_PX) / FLORA_ATLAS_PX;
      const v1 = ((row + 1) * FLORA_CELL_PX - FLORA_GUTTER_PX) / FLORA_ATLAS_PX;
      return [id, [u0, v0, u1, v1] as const];
    }),
  ) as Readonly<Record<FloraCellId, readonly [number, number, number, number]>>;

/** Inner UV rect `[u0, v0, u1, v1]` of a flora cell in `flora_base.png`. */
export const floraCellUvRect = (id: FloraCellId): readonly [number, number, number, number] =>
  FLORA_CELL_UVS[id];
