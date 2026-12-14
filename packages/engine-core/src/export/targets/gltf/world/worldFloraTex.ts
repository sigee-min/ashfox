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
import { compileWorkspaceSprite } from '../../../../compiler/directory/spriteProducts';
import { createDefaultFloraSprites } from './worldFloraDefaults';
import type { WorldAtlasPng } from './atlasPng';

export { FLORA_CELL_PX, FLORA_ATLAS_PX, FLORA_CELL_GUTTER_PX, FLORA_CELL_STRIDE_PX };

const floraSlot = (id: FloraCellId, i: number) => ({
  id,
  x: (i % FLORA_ATLAS_COLS) * FLORA_CELL_STRIDE_PX,
  y: Math.floor(i / FLORA_ATLAS_COLS) * FLORA_CELL_STRIDE_PX,
});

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

type FloraEntry = SpriteProduct | (() => SpriteProduct);

const packFloraAtlasPng = (catalog: ReadonlyMap<FloraCellId, FloraEntry>): Uint8Array => {
  assertFloraCapacity(catalog.size);
  const rgba = new Uint8Array(FLORA_ATLAS_PX * FLORA_ATLAS_PX * 4);
  const cell = new Uint8Array(FLORA_CELL_STRIDE_PX ** 2 * 4);
  let index = 0;
  for (const [id, entry] of catalog) {
    const slot = floraSlot(id, index++);
    const sprite = typeof entry === 'function' ? entry() : entry;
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

export const createFloraAtlasBuilder = (compile: typeof compileWorkspaceSprite) => {
  const defaults = createDefaultFloraSprites(compile);
  const getDefaultAtlas = createLazyValue<WorldAtlasPng>(() => ({
    bytes: packFloraAtlasPng(defaults),
    ownership: 'retained',
  }));
  return (sprites?: ReadonlyMap<FloraCellId, SpriteProduct>): WorldAtlasPng => {
    if (!sprites?.size) return getDefaultAtlas();
    // Merge before resolving lazy cells so overrides keep their standard slots.
    const catalog = floraCatalog<FloraEntry>(defaults, sprites);
    return { bytes: packFloraAtlasPng(catalog), ownership: 'disposable' };
  };
};

/** Deterministic 512x512 RGBA native 64x64 SDF ground flora atlas (`chunks/textures/flora_base.png`). */
export const buildFloraAtlasPng = createFloraAtlasBuilder(compileWorkspaceSprite);

const UV_EPS = 0.125 / FLORA_ATLAS_PX;

const standardUvs = new Map(
  FLORA_CELL_IDS.map(floraSlot).map((slot) => [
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
