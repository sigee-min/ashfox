import { createLazyValue } from '../../../../lazy';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import {
  paintBirchSpray,
  paintBroadleafCluster,
  paintConiferBough,
  paintConiferSpire,
  paintFallenLog,
  paintPalmFrond,
  type FloraCellCanvas,
  type FloraRgb,
} from './worldFloraPaint';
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
  'conifer_bough',
  'conifer_spire',
  'broadleaf_cluster',
  'birch_spray',
  'palm_frond',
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
  conifer_bough: paintConiferBough,
  conifer_spire: paintConiferSpire,
  broadleaf_cluster: paintBroadleafCluster,
  birch_spray: paintBirchSpray,
  palm_frond: paintPalmFrond,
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

const cross2 = (o: Pt2, a: Pt2, b: Pt2): number =>
  (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

const convexHullCcw = (pts: Pt2[]): Pt2[] => {
  const sorted = [...pts].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (sorted.length <= 2) return sorted;
  const lower: Pt2[] = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross2(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0)
      lower.pop();
    lower.push(p);
  }
  const upper: Pt2[] = [];
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const p = sorted[i]!;
    while (upper.length >= 2 && cross2(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0)
      upper.pop();
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return [...lower, ...upper];
};

const outerIntersect = (a1: Pt2, a2: Pt2, b1: Pt2, b2: Pt2): Pt2 | null => {
  const [dax, day] = [a2[0] - a1[0], a2[1] - a1[1]];
  const [dbx, dby] = [b2[0] - b1[0], b2[1] - b1[1]];
  const denom = dax * dby - day * dbx;
  if (Math.abs(denom) < 1e-8) return null;
  const t = ((b1[0] - a1[0]) * dby - (b1[1] - a1[1]) * dbx) / denom;
  const s = ((b1[0] - a1[0]) * day - (b1[1] - a1[1]) * dax) / denom;
  if (t < 1 - 1e-6 || s < 1 - 1e-6) return null;
  const q: Pt2 = [a1[0] + dax * t, a1[1] + day * t];
  return q[0] >= -1e-4 && q[0] <= 1 + 1e-4 && q[1] >= -1e-4 && q[1] <= 1 + 1e-4
    ? [clamp01(q[0]), clamp01(q[1])]
    : null;
};

const findBestEdgeMerge = (pts: readonly Pt2[]) => {
  let bestIdx = -1;
  let bestQ: Pt2 | null = null;
  let bestArea = Infinity;
  const m = pts.length;
  for (let i = 0; i < m; i += 1) {
    const p0 = pts[(i - 1 + m) % m]!;
    const p1 = pts[i]!;
    const p2 = pts[(i + 1) % m]!;
    const p3 = pts[(i + 2) % m]!;
    const q = outerIntersect(p0, p1, p3, p2);
    if (!q) continue;
    const area = Math.abs(cross2(q, p1, p2));
    if (area < bestArea) [bestArea, bestIdx, bestQ] = [area, i, q];
  }
  return bestIdx >= 0 && bestQ ? { bestIdx, bestQ } : null;
};

const dropSmallestCorner = (pts: Pt2[]): void => {
  let minArea = Infinity;
  let drop = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const prev = pts[(i - 1 + pts.length) % pts.length]!;
    const nxt = pts[(i + 1) % pts.length]!;
    const a = Math.abs(cross2(prev, pts[i]!, nxt));
    if (a < minArea) [minArea, drop] = [a, i];
  }
  pts.splice(drop, 1);
};

const reduceHullToMax6 = (hull: Pt2[]): Pt2[] => {
  const pts = [...hull];
  while (pts.length > 6) {
    const merge = findBestEdgeMerge(pts);
    if (!merge) break;
    if ((merge.bestIdx + 1) % pts.length > merge.bestIdx) pts.splice(merge.bestIdx, 2, merge.bestQ);
    else {
      pts[merge.bestIdx] = merge.bestQ;
      pts.shift();
    }
  }
  while (pts.length > 6) dropSmallestCorner(pts);
  return pts;
};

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

const computeCellHullUv = (rgba: Uint8Array, size: number, gutter: number): readonly Pt2[] => {
  const inner = Math.max(1, size - 2 * gutter);
  const pad = 1.5 / inner;
  const extrema: Pt2[] = [];
  for (let y = gutter; y < size - gutter; y += 1) {
    const span = scanRowAlphaBounds(rgba, size, gutter, y);
    if (!span) continue;
    const x0 = clamp01((span[0] - gutter) / inner - pad);
    const x1 = clamp01((span[1] + 1 - gutter) / inner + pad);
    const y0 = clamp01(1 - (y + 1 - gutter) / inner - pad);
    const y1 = clamp01(1 - (y - gutter) / inner + pad);
    extrema.push([x0, y0], [x1, y0], [x1, y1], [x0, y1]);
  }
  if (extrema.length === 0) {
    return [
      [0, 1],
      [1, 1],
      [1, 0],
      [0.5, 0],
      [0, 0],
    ];
  }
  const reduced = reduceHullToMax6(convexHullCcw(extrema));
  while (reduced.length < 5) {
    const a = reduced[0]!;
    const b = reduced[1]!;
    reduced.splice(1, 0, [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5]);
  }
  return Object.freeze(reduced.map(([lu, yUp]) => [lu, 1 - yUp] as const));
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
