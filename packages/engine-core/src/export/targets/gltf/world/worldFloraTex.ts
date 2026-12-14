import { padCutoutCell } from '../../../../textures/procedural/cutout';
import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import {
  assertFloraCanvas,
  assertFloraCapacity,
  FLORA_ATLAS_COLS,
  FLORA_ATLAS_PX,
  FLORA_CELL_GUTTER_PX,
  FLORA_CELL_STRIDE_PX,
  FLORA_CELL_PX,
  floraCatalog,
  FLORA_CELL_IDS,
  type FloraCellId,
} from '../../../../project/directory/worldFlora';
import { createLazyValue } from '../../../../lazy';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { sealCanonicalRgba } from '../../../../textures/textureRecipe/raster';
import { compileDefaultFloraSprites } from './worldFloraDefaults';
import type { WorldAtlasPng } from './atlasPng';

export { FLORA_CELL_PX, FLORA_ATLAS_PX, FLORA_CELL_GUTTER_PX, FLORA_CELL_STRIDE_PX };

interface FloraSlotSpec {
  readonly id: FloraCellId;
  readonly x: number;
  readonly y: number;
}

const floraSlots = (ids: readonly FloraCellId[]): readonly FloraSlotSpec[] => {
  assertFloraCapacity(ids.length);
  return ids.map((id, i) => ({
    id,
    x: (i % FLORA_ATLAS_COLS) * FLORA_CELL_STRIDE_PX,
    y: Math.floor(i / FLORA_ATLAS_COLS) * FLORA_CELL_STRIDE_PX,
  }));
};

const blitSpriteProductToCell = (
  id: FloraCellId,
  sprite: SpriteProduct,
  cell: Uint8Array,
): void => {
  const { width, height, rgba } = sprite.raster;
  assertFloraCanvas(id, width, height);
  cell.fill(0);
  const rowBytes = FLORA_CELL_PX * 4;
  for (let y = 0; y < FLORA_CELL_PX; y += 1) {
    const srcOff = y * rowBytes;
    const dstOff = ((FLORA_CELL_GUTTER_PX + y) * FLORA_CELL_STRIDE_PX + FLORA_CELL_GUTTER_PX) * 4;
    for (let i = 0; i < rowBytes; i += 1) cell[dstOff + i] = rgba.at(srcOff + i)!;
  }
};

const getDefaultFloraSprites = createLazyValue<ReadonlyMap<FloraCellId, SpriteProduct>>(
  compileDefaultFloraSprites,
);

const packFloraAtlasPng = (sprites: ReadonlyMap<FloraCellId, SpriteProduct>): Uint8Array => {
  const rgba = new Uint8Array(FLORA_ATLAS_PX * FLORA_ATLAS_PX * 4);
  const cell = new Uint8Array(FLORA_CELL_STRIDE_PX ** 2 * 4);
  const catalog = floraCatalog(getDefaultFloraSprites(), sprites);
  for (const slot of floraSlots([...catalog.keys()])) {
    const sprite = catalog.get(slot.id)!;
    blitSpriteProductToCell(slot.id, sprite, cell);
    padCutoutCell(cell, FLORA_CELL_STRIDE_PX);
    for (let y = 0; y < FLORA_CELL_STRIDE_PX; y += 1) {
      const srcOff = y * FLORA_CELL_STRIDE_PX * 4;
      const dstOff = ((slot.y + y) * FLORA_ATLAS_PX + slot.x) * 4;
      rgba.set(cell.subarray(srcOff, srcOff + FLORA_CELL_STRIDE_PX * 4), dstOff);
    }
  }
  return encodeCanonicalPng(
    Object.freeze({ width: FLORA_ATLAS_PX, height: FLORA_ATLAS_PX, rgba: sealCanonicalRgba(rgba) }),
  );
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

const standardUvs = new Map(
  floraSlots(FLORA_CELL_IDS).map((slot) => [
    slot.id,
    [
      (slot.x + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
      (slot.y + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
      (slot.x + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
      (slot.y + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
    ] as const,
  ]),
);

export const floraCellUvRect = (id: FloraCellId): readonly [number, number, number, number] => {
  const uv = standardUvs.get(id);
  if (!uv) throw new Error(`Unknown flora cell ${id}`);
  return uv;
};
