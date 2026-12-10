import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import { FLORA_CELL_IDS, type FloraCellId } from '../../../../compiler/world/flora/contract';
import { createLazyValue } from '../../../../lazy';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import { compileDefaultFloraSprites } from './worldFloraDefaults';
import type { WorldAtlasPng } from './atlasPng';

export { FLORA_CELL_IDS, type FloraCellId };

export const FLORA_ATLAS_PX = 512;
export const FLORA_CELL_PX = 64;
export const FLORA_CELL_GUTTER_PX = 8; // 8px RGB-bled bleed gutter on all 4 sides (80px slot = 8 * 10, exact mip0..3 alignment)
export const FLORA_CELL_STRIDE_PX = FLORA_CELL_PX + FLORA_CELL_GUTTER_PX * 2; // 80px
const ATLAS_COLS = 6; // 6 * 80 = 480 <= 512, 4 * 80 = 320 <= 512 (24 slots)

type FloraRgb = readonly [number, number, number];

interface FloraSlotSpec {
  readonly id: FloraCellId;
  readonly x: number;
  readonly y: number;
}

const FLORA_SLOTS: readonly FloraSlotSpec[] = FLORA_CELL_IDS.map((id, i) => ({
  id,
  x: (i % ATLAS_COLS) * FLORA_CELL_STRIDE_PX,
  y: Math.floor(i / ATLAS_COLS) * FLORA_CELL_STRIDE_PX,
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
  for (let pass = 0; pass < FLORA_CELL_GUTTER_PX; pass += 1) {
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

const blitSpriteProductToCell = (id: FloraCellId, sprite: SpriteProduct): Uint8Array => {
  const { width, height, rgba } = sprite.raster;
  if (width !== FLORA_CELL_PX || height !== FLORA_CELL_PX) {
    throw new Error(
      `Flora sprite "${id}" must be ${FLORA_CELL_PX}x${FLORA_CELL_PX}, got ${width}x${height}`,
    );
  }
  const src = rgba.copy();
  const cellRgba = new Uint8Array(FLORA_CELL_STRIDE_PX * FLORA_CELL_STRIDE_PX * 4);
  const rowBytes = FLORA_CELL_PX * 4;
  for (let y = 0; y < FLORA_CELL_PX; y += 1) {
    const srcOff = y * rowBytes;
    const dstOff = ((FLORA_CELL_GUTTER_PX + y) * FLORA_CELL_STRIDE_PX + FLORA_CELL_GUTTER_PX) * 4;
    cellRgba.set(src.subarray(srcOff, srcOff + rowBytes), dstOff);
  }
  bleedCellRgb(cellRgba, FLORA_CELL_STRIDE_PX);
  return cellRgba;
};

const getDefaultFloraSprites = createLazyValue<ReadonlyMap<FloraCellId, SpriteProduct>>(
  compileDefaultFloraSprites,
);

const packFloraAtlasPng = (sprites: ReadonlyMap<FloraCellId, SpriteProduct>): Uint8Array => {
  const rgba = new Uint8Array(FLORA_ATLAS_PX * FLORA_ATLAS_PX * 4);
  const defaults = sprites.size < FLORA_CELL_IDS.length ? getDefaultFloraSprites() : null;
  for (const slot of FLORA_SLOTS) {
    const sprite = sprites.get(slot.id) ?? defaults?.get(slot.id);
    if (!sprite) throw new Error(`Missing compiled flora sprite for "${slot.id}"`);
    const cellRgba = blitSpriteProductToCell(slot.id, sprite);
    for (let y = 0; y < FLORA_CELL_STRIDE_PX; y += 1) {
      const srcOff = y * FLORA_CELL_STRIDE_PX * 4;
      const dstOff = ((slot.y + y) * FLORA_ATLAS_PX + slot.x) * 4;
      rgba.set(cellRgba.subarray(srcOff, srcOff + FLORA_CELL_STRIDE_PX * 4), dstOff);
    }
  }
  return encodeCanonicalPng(createCanonicalTextureRaster(FLORA_ATLAS_PX, FLORA_ATLAS_PX, rgba));
};

const getDefaultFloraAtlasPng = createLazyValue<WorldAtlasPng>(() => ({
  bytes: packFloraAtlasPng(getDefaultFloraSprites()),
  ownership: 'retained',
}));

/** Deterministic 512x512 RGBA native 64x64 SDF ground flora atlas (`chunks/textures/flora_base.png`). */
export const buildFloraAtlasPng = (
  floraSprites?: ReadonlyMap<FloraCellId, SpriteProduct>,
): WorldAtlasPng =>
  floraSprites && floraSprites.size > 0
    ? { bytes: packFloraAtlasPng(floraSprites), ownership: 'disposable' }
    : getDefaultFloraAtlasPng();

const UV_EPS = 0.125 / FLORA_ATLAS_PX;

const FLORA_CELL_UVS: Readonly<Record<FloraCellId, readonly [number, number, number, number]>> =
  Object.fromEntries(
    FLORA_SLOTS.map((slot) => [
      slot.id,
      [
        (slot.x + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
        (slot.y + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
        (slot.x + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
        (slot.y + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
      ] as const,
    ]),
  ) as Readonly<Record<FloraCellId, readonly [number, number, number, number]>>;

/** Full uncropped 64x64 cell UV rect `[u0, v0, u1, v1]` in `flora_base.png` (1:1 uniform pixel scale). */
export const floraCellUvRect = (id: FloraCellId): readonly [number, number, number, number] =>
  FLORA_CELL_UVS[id];
