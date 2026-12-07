import { createLazyValue } from '../../../../lazy';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { BLOOM_PIXEL_SPRITES } from './worldFloraBlooms';
import { FOLIAGE_PIXEL_SPRITES, type FloraRgb, type PixelSprite16 } from './worldFloraPixels';

export const FLORA_ATLAS_PX = 512;
export const FLORA_SPRITE_GRID = 16;
export const FLORA_UPSCALE = 4;
const CELL_INNER_PX = FLORA_SPRITE_GRID * FLORA_UPSCALE; // 64px exact 4x nearest-neighbor
const CELL_GUTTER_PX = 8; // 8px RGB-bled bleed gutter on all 4 sides (80px slot = 8 * 10, exact mip0..3 alignment)
const CELL_STRIDE_PX = CELL_INNER_PX + CELL_GUTTER_PX * 2; // 80px
const ATLAS_COLS = 6; // 6 * 80 = 480 <= 512, 4 * 80 = 320 <= 512 (24 slots)

export const FLORA_CELL_IDS = [
  'short_grass',
  'tall_grass',
  'double_tall_grass_lower',
  'double_tall_grass_upper',
  'fern',
  'large_fern_lower',
  'large_fern_upper',
  'arid_scrub',
  'alpine_sedge',
  'cattail_reeds_lower',
  'cattail_reeds_upper',
  'poppy',
  'dandelion',
  'cornflower',
  'oxeye_daisy',
  'allium',
  'lilac_lower',
  'lilac_upper',
  'flowerbed_clover',
  'flowerbed_petals',
  'red_mushroom',
  'brown_mushroom',
] as const;

export type FloraCellId = (typeof FLORA_CELL_IDS)[number];

const PIXEL_SPRITES: Readonly<Record<FloraCellId, PixelSprite16>> = {
  ...FOLIAGE_PIXEL_SPRITES,
  ...BLOOM_PIXEL_SPRITES,
};

interface FloraSlotSpec {
  readonly id: FloraCellId;
  readonly x: number;
  readonly y: number;
}

const FLORA_SLOTS: readonly FloraSlotSpec[] = FLORA_CELL_IDS.map((id, i) => ({
  id,
  x: (i % ATLAS_COLS) * CELL_STRIDE_PX,
  y: Math.floor(i / ATLAS_COLS) * CELL_STRIDE_PX,
}));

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
  const scratch = new Uint8Array(rgba.length);
  for (let pass = 0; pass < CELL_GUTTER_PX; pass += 1) {
    scratch.set(rgba);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const off = (y * size + x) * 4;
        if (scratch[off + 3]! > 0) continue;
        const rgb = averageNeighborRgb(scratch, x, y, size);
        if (!rgb) continue;
        rgba[off] = rgb[0];
        rgba[off + 1] = rgb[1];
        rgba[off + 2] = rgb[2];
      }
    }
  }
};

const fillUpscaledBlock = (cellRgba: Uint8Array, gx: number, gy: number, rgb: FloraRgb): void => {
  const baseX = CELL_GUTTER_PX + gx * FLORA_UPSCALE;
  const baseY = CELL_GUTTER_PX + gy * FLORA_UPSCALE;
  for (let dy = 0; dy < FLORA_UPSCALE; dy += 1) {
    const rowOff = (baseY + dy) * CELL_STRIDE_PX + baseX;
    for (let dx = 0; dx < FLORA_UPSCALE; dx += 1) {
      const off = (rowOff + dx) * 4;
      cellRgba[off] = rgb[0];
      cellRgba[off + 1] = rgb[1];
      cellRgba[off + 2] = rgb[2];
      cellRgba[off + 3] = 255;
    }
  }
};

const rasterizePixelSprite = (sprite: PixelSprite16): Uint8Array => {
  const cellRgba = new Uint8Array(CELL_STRIDE_PX * CELL_STRIDE_PX * 4);
  for (let gy = 0; gy < FLORA_SPRITE_GRID; gy += 1) {
    const row = sprite.rows[gy]!;
    for (let gx = 0; gx < FLORA_SPRITE_GRID; gx += 1) {
      const rgb = sprite.palette[row[gx]!];
      if (rgb) fillUpscaledBlock(cellRgba, gx, gy, rgb);
    }
  }
  bleedCellRgb(cellRgba, CELL_STRIDE_PX);
  return cellRgba;
};

const getFloraAtlasPng = createLazyValue<Uint8Array>(() => {
  const rgba = new Uint8Array(FLORA_ATLAS_PX * FLORA_ATLAS_PX * 4);
  for (const slot of FLORA_SLOTS) {
    const cellRgba = rasterizePixelSprite(PIXEL_SPRITES[slot.id]);
    for (let y = 0; y < CELL_STRIDE_PX; y += 1) {
      const srcOff = y * CELL_STRIDE_PX * 4;
      const dstOff = ((slot.y + y) * FLORA_ATLAS_PX + slot.x) * 4;
      rgba.set(cellRgba.subarray(srcOff, srcOff + CELL_STRIDE_PX * 4), dstOff);
    }
  }
  return encodeCanonicalPng(createCanonicalTextureRaster(FLORA_ATLAS_PX, FLORA_ATLAS_PX, rgba));
});

/** Procedural 512x512 RGBA alpha-cutout 16x16 pixel-art flora atlas (`chunks/textures/flora_base.png`). */
export const buildFloraAtlasPng = (): Uint8Array => getFloraAtlasPng();

const UV_EPS = 0.125 / FLORA_ATLAS_PX;

const FLORA_CELL_UVS: Readonly<Record<FloraCellId, readonly [number, number, number, number]>> =
  Object.fromEntries(
    FLORA_SLOTS.map((slot) => [
      slot.id,
      [
        (slot.x + CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
        (slot.y + CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
        (slot.x + CELL_GUTTER_PX + CELL_INNER_PX) / FLORA_ATLAS_PX - UV_EPS,
        (slot.y + CELL_GUTTER_PX + CELL_INNER_PX) / FLORA_ATLAS_PX - UV_EPS,
      ] as const,
    ]),
  ) as Readonly<Record<FloraCellId, readonly [number, number, number, number]>>;

/** Full uncropped 16x16 cell UV rect `[u0, v0, u1, v1]` in `flora_base.png` (1:1 uniform pixel scale). */
export const floraCellUvRect = (id: FloraCellId): readonly [number, number, number, number] =>
  FLORA_CELL_UVS[id];
