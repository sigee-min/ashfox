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
  standardFloraCellIds,
  standardFloraFiles,
  standardFloraSources,
  type FloraCellId,
} from '../../../../project/directory/worldFlora';
import { createLazyValue } from '../../../../lazy';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { sealCanonicalRgba } from '../../../../textures/textureRecipe/raster';
import { compileWorkspaceSprite } from '../../../../compiler/directory/models';
import { createSpriteWorkspaceCache } from '../../../../compiler/directory/workspace';
import { readEmbeddedSource } from '../../../../sdk/library';
import type { WorldAtlasPng } from './worldAtlasCustom';

export { FLORA_CELL_PX, FLORA_ATLAS_PX, FLORA_CELL_GUTTER_PX, FLORA_CELL_STRIDE_PX };

const createDefaultFloraSprites = (
  compile: typeof compileWorkspaceSprite,
): ReadonlyMap<FloraCellId, () => SpriteProduct> => {
  const files = createLazyValue(() => standardFloraFiles(readEmbeddedSource));
  const cache = createSpriteWorkspaceCache();
  const compileDefault = (id: FloraCellId, path: string): SpriteProduct => {
    const { result } = compile(files(), path, cache, id);
    if (!result.ok) {
      throw new Error(
        `Failed to compile flora sprite ${path}#${id}: ${result.diagnostics[0]?.actual ?? 'invalid sprite'}`,
      );
    }
    return result.products[0]!;
  };
  return new Map(
    standardFloraSources().map(({ id, stdPath }) => [
      id,
      createLazyValue(() => compileDefault(id, stdPath)),
    ]),
  );
};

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
  const getDefaults = createLazyValue(() => createDefaultFloraSprites(compile));
  const getDefaultAtlas = createLazyValue<WorldAtlasPng>(() => ({
    bytes: packFloraAtlasPng(getDefaults()),
    ownership: 'retained',
  }));
  return (
    sprites?: ReadonlyMap<FloraCellId, SpriteProduct>,
    cells?: readonly string[],
  ): WorldAtlasPng => {
    const defaults = getDefaults();
    if (!sprites?.size && (!cells || cells.length === defaults.size)) return getDefaultAtlas();
    // Merge before resolving lazy cells so overrides keep their standard slots.
    const catalog = floraCatalog<FloraEntry>(defaults, sprites ?? new Map());
    return {
      bytes: packFloraAtlasPng(
        cells ? new Map(cells.map((id) => [id, catalog.get(id)!])) : catalog,
      ),
      ownership: 'disposable',
    };
  };
};

const UV_EPS = 0.125 / FLORA_ATLAS_PX;

const slots = Array.from({ length: FLORA_ATLAS_COLS ** 2 }, (_, i) => floraSlot('', i)).map(
  (slot) =>
    [
      (slot.x + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
      (slot.y + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
      (slot.x + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
      (slot.y + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
    ] as const,
);

export const floraCellUvRect = (id: FloraCellId | number) => {
  const uv = slots[typeof id === 'number' ? id : standardFloraCellIds().indexOf(id)];
  if (!uv) throw new Error(`Unknown flora cell ${id}`);
  return uv;
};
