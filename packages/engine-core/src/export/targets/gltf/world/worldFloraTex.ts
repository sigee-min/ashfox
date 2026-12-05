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

const FLORA_ATLAS_PX = 1024;
const HERO_CELL_PX = 256;
const HERO_GUTTER_PX = 6;
const SMALL_CELL_PX = 128;
const SMALL_GUTTER_PX = 4;

const FLORA_CELL_IDS = [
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
] as const;

export type FloraCellId = (typeof FLORA_CELL_IDS)[number];

interface FloraSlotSpec {
  readonly id: FloraCellId;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly gutter: number;
}

const HERO_IDS: readonly FloraCellId[] = FLORA_CELL_IDS.slice(0, 8);
const SMALL_IDS: readonly FloraCellId[] = FLORA_CELL_IDS.slice(8);

const FLORA_SLOTS: readonly FloraSlotSpec[] = [
  ...HERO_IDS.map((id, i) => ({
    id,
    x: (i % 4) * HERO_CELL_PX,
    y: Math.floor(i / 4) * HERO_CELL_PX,
    size: HERO_CELL_PX,
    gutter: HERO_GUTTER_PX,
  })),
  ...SMALL_IDS.map((id, i) => ({
    id,
    x: (i % 8) * SMALL_CELL_PX,
    y: 512 + Math.floor(i / 8) * SMALL_CELL_PX,
    size: SMALL_CELL_PX,
    gutter: SMALL_GUTTER_PX,
  })),
];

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

const getFloraAtlasPng = createLazyValue<Uint8Array>(() => {
  const rgba = new Uint8Array(FLORA_ATLAS_PX * FLORA_ATLAS_PX * 4);
  for (const slot of FLORA_SLOTS) {
    const cellRgba = new Uint8Array(slot.size * slot.size * 4);
    CELL_PAINTERS[slot.id]({ rgba: cellRgba, size: slot.size, gutter: slot.gutter });
    bleedCellRgb(cellRgba, slot.size);
    for (let y = 0; y < slot.size; y += 1) {
      const srcOff = y * slot.size * 4;
      const dstOff = ((slot.y + y) * FLORA_ATLAS_PX + slot.x) * 4;
      rgba.set(cellRgba.subarray(srcOff, srcOff + slot.size * 4), dstOff);
    }
  }
  return encodeCanonicalPng(createCanonicalTextureRaster(FLORA_ATLAS_PX, FLORA_ATLAS_PX, rgba));
});

/** Procedural 1024x1024 RGBA alpha-cutout botanical flora & tree canopy sheet (`chunks/textures/flora_base.png`). */
export const buildFloraAtlasPng = (): Uint8Array => getFloraAtlasPng();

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
