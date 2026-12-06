import { createLazyValue } from '../../../../lazy';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { paintFallenLog, type FloraCellCanvas, type FloraRgb } from './worldFloraPaint';
import {
  paintAlpineSedge,
  paintAridScrub,
  paintCattailReeds,
  paintCloverPatch,
  paintFern,
  paintGlowFrond,
  paintMossyBoulder,
  paintMushroom,
  paintShortTuft,
  paintTallGrass,
  paintWildflower,
} from './worldFloraGround';
import {
  paintCornflower,
  paintDaisy,
  paintDandelion,
  paintDoubleTallGrass,
  paintGiantFern,
  paintPoppy,
  paintTallLupine,
} from './worldFloraTall';

const FLORA_ATLAS_PX = 2048;
const CELL_PX = 256;
const CELL_GUTTER_PX = 6;
const ATLAS_COLS = 8;

export const FLORA_CELL_IDS = [
  'fern',
  'cattail_reeds',
  'fallen_log',
  'tall_grass',
  'short_tuft',
  'clover_patch',
  'wildflower_warm',
  'wildflower_cool',
  'mushroom',
  'arid_scrub',
  'alpine_sedge',
  'glow_frond',
  'mossy_boulder',
  'double_tall_grass',
  'giant_fern',
  'tall_lupine',
  'wildflower_poppy',
  'wildflower_dandelion',
  'wildflower_cornflower',
  'wildflower_daisy',
] as const;

export type FloraCellId = (typeof FLORA_CELL_IDS)[number];

interface FloraSlotSpec {
  readonly id: FloraCellId;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly gutter: number;
}

const FLORA_SLOTS: readonly FloraSlotSpec[] = FLORA_CELL_IDS.map((id, i) => ({
  id,
  x: (i % ATLAS_COLS) * CELL_PX,
  y: Math.floor(i / ATLAS_COLS) * CELL_PX,
  size: CELL_PX,
  gutter: CELL_GUTTER_PX,
}));

const CELL_PAINTERS: Readonly<Record<FloraCellId, (c: FloraCellCanvas) => void>> = {
  fern: paintFern,
  cattail_reeds: paintCattailReeds,
  fallen_log: paintFallenLog,
  tall_grass: paintTallGrass,
  short_tuft: paintShortTuft,
  clover_patch: paintCloverPatch,
  wildflower_warm: (c) => paintWildflower(c, [238, 188, 74], [218, 108, 52]),
  wildflower_cool: (c) => paintWildflower(c, [176, 196, 242], [236, 224, 138]),
  mushroom: paintMushroom,
  arid_scrub: paintAridScrub,
  alpine_sedge: paintAlpineSedge,
  glow_frond: paintGlowFrond,
  mossy_boulder: paintMossyBoulder,
  double_tall_grass: paintDoubleTallGrass,
  giant_fern: paintGiantFern,
  tall_lupine: paintTallLupine,
  wildflower_poppy: paintPoppy,
  wildflower_dandelion: paintDandelion,
  wildflower_cornflower: paintCornflower,
  wildflower_daisy: paintDaisy,
};

const NEIGHBORS: readonly (readonly [number, number])[] = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
];

const hasColorSample = (snap: Uint8Array, off: number): boolean =>
  snap[off + 3]! > 0 || snap[off]! > 0 || snap[off + 1]! > 0 || snap[off + 2]! > 0;

const averageNeighborRgb = (snap: Uint8Array, x: number, y: number, w: number): FloraRgb | null => {
  let [sr, sg, sb, count] = [0, 0, 0, 0];
  for (const [dx, dy] of NEIGHBORS) {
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

const bleedCellRgb = (rgba: Uint8Array, size: number): void => {
  for (let pass = 0; pass < 4; pass += 1) {
    const snap = rgba.slice();
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const off = (y * size + x) * 4;
        if (snap[off + 3]! > 0) continue;
        const rgb = averageNeighborRgb(snap, x, y, size);
        if (!rgb) continue;
        rgba[off] = rgb[0];
        rgba[off + 1] = rgb[1];
        rgba[off + 2] = rgb[2];
      }
    }
  }
};

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

type Pt2 = readonly [number, number];

interface RowSpanUv {
  readonly x0: number;
  readonly x1: number;
  readonly yUp: number;
}

const scanRowAlphaBounds = (
  rgba: Uint8Array,
  size: number,
  gutter: number,
  y: number,
): readonly [number, number] | null => {
  let minX = size;
  let maxX = -1;
  for (let x = gutter; x < size - gutter; x += 1) {
    if (rgba[(y * size + x) * 4 + 3]! <= 0) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
  }
  return maxX >= minX ? [minX, maxX] : null;
};

const scoreApexX = (
  spans: readonly RowSpanUv[],
  bx0: number,
  bx1: number,
  y0: number,
  y1: number,
  ax: number,
): number => {
  const dy = Math.max(1e-4, y1 - y0);
  let covered = 0;
  for (let i = 0; i < spans.length; i += 1) {
    const sp = spans[i]!;
    const f = clamp01((sp.yUp - y0) / dy);
    const lx = bx0 + (ax - bx0) * f;
    const rx = bx1 + (ax - bx1) * f;
    const overlap = Math.min(sp.x1, rx) - Math.max(sp.x0, lx);
    if (overlap > 0) covered += overlap;
  }
  return covered;
};

const computeCellHullUv = (rgba: Uint8Array, size: number, gutter: number): readonly Pt2[] => {
  const inner = Math.max(1, size - 2 * gutter);
  const pad = 1.5 / inner;
  const spans: RowSpanUv[] = [];
  let [minX, maxX, minY, maxY] = [1, 0, 1, 0];
  for (let y = gutter; y < size - gutter; y += 1) {
    const span = scanRowAlphaBounds(rgba, size, gutter, y);
    if (!span) continue;
    const x0 = clamp01((span[0] - gutter) / inner - pad);
    const x1 = clamp01((span[1] + 1 - gutter) / inner + pad);
    const y0 = clamp01(1 - (y + 1 - gutter) / inner - pad);
    const y1 = clamp01(1 - (y - gutter) / inner + pad);
    spans.push({ x0, x1, yUp: (y0 + y1) * 0.5 });
    if (x0 < minX) minX = x0;
    if (x1 > maxX) maxX = x1;
    if (y0 < minY) minY = y0;
    if (y1 > maxY) maxY = y1;
  }
  if (spans.length === 0) {
    return Object.freeze([
      [0, 1],
      [1, 1],
      [0.5, 0],
    ] as const);
  }
  const bx0 = clamp01(minX);
  const bx1 = Math.max(bx0 + 0.05, clamp01(maxX));
  const y0 = clamp01(minY);
  const y1 = Math.min(1, Math.max(y0 + 0.05, maxY));
  let bestApex = (bx0 + bx1) * 0.5;
  let bestCov = -1;
  for (let k = 0; k <= 12; k += 1) {
    const ax = bx0 + (bx1 - bx0) * (0.1 + 0.8 * (k / 12));
    const cov = scoreApexX(spans, bx0, bx1, y0, y1, ax);
    if (cov > bestCov) [bestCov, bestApex] = [cov, ax];
  }
  return Object.freeze([
    [bx0, 1 - y0],
    [bx1, 1 - y0],
    [clamp01(bestApex), 1 - y1],
  ] as const);
};

interface BuiltFloraAtlas {
  readonly png: Uint8Array;
  readonly hulls: Readonly<Record<FloraCellId, readonly Pt2[]>>;
}

const getFloraAtlas = createLazyValue<BuiltFloraAtlas>(() => {
  const rgba = new Uint8Array(FLORA_ATLAS_PX * FLORA_ATLAS_PX * 4);
  const hulls = {} as Record<FloraCellId, readonly Pt2[]>;
  for (const slot of FLORA_SLOTS) {
    const cellRgba = new Uint8Array(slot.size * slot.size * 4);
    CELL_PAINTERS[slot.id]({ rgba: cellRgba, size: slot.size, gutter: slot.gutter });
    hulls[slot.id] = computeCellHullUv(cellRgba, slot.size, slot.gutter);
    bleedCellRgb(cellRgba, slot.size);
    for (let y = 0; y < slot.size; y += 1) {
      const srcOff = y * slot.size * 4;
      const dstOff = ((slot.y + y) * FLORA_ATLAS_PX + slot.x) * 4;
      rgba.set(cellRgba.subarray(srcOff, srcOff + slot.size * 4), dstOff);
    }
  }
  return {
    png: encodeCanonicalPng(createCanonicalTextureRaster(FLORA_ATLAS_PX, FLORA_ATLAS_PX, rgba)),
    hulls: Object.freeze(hulls),
  };
});

/** Procedural 1024x1024 RGBA alpha-cutout botanical flora & tree canopy sheet (`chunks/textures/flora_base.png`). */
export const buildFloraAtlasPng = (): Uint8Array => getFloraAtlas().png;

/** Tight 5-6 vertex CCW alpha-cutout polygon hull `[lu, lv]` in `[0, 1]^2` for a flora cell. */
export const floraCellHull = (id: FloraCellId): readonly Pt2[] => getFloraAtlas().hulls[id];

const FLORA_CELL_UVS: Readonly<Record<FloraCellId, readonly [number, number, number, number]>> =
  Object.fromEntries(
    FLORA_SLOTS.map((slot) => [
      slot.id,
      [
        (slot.x + slot.gutter) / FLORA_ATLAS_PX,
        (slot.y + slot.gutter) / FLORA_ATLAS_PX,
        (slot.x + slot.size - slot.gutter) / FLORA_ATLAS_PX,
        (slot.y + slot.size - slot.gutter) / FLORA_ATLAS_PX,
      ] as const,
    ]),
  ) as Readonly<Record<FloraCellId, readonly [number, number, number, number]>>;

/** Inner UV rect `[u0, v0, u1, v1]` of a botanical flora/canopy cell in `flora_base.png`. */
export const floraCellUvRect = (id: FloraCellId): readonly [number, number, number, number] =>
  FLORA_CELL_UVS[id];
