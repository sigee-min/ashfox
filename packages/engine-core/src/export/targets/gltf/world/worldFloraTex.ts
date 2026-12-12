import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import {
  floraCatalog,
  FLORA_CELL_IDS,
  type FloraCellId,
} from '../../../../project/directory/worldFlora';
import { createLazyValue } from '../../../../lazy';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { sealCanonicalRgba } from '../../../../textures/textureRecipe/raster';
import { compileDefaultFloraSprites } from './worldFloraDefaults';
import type { WorldAtlasPng } from './atlasPng';

export const FLORA_ATLAS_PX = 512;
export const FLORA_CELL_PX = 64;
export const FLORA_CELL_GUTTER_PX = 8; // 8px RGB-bled bleed gutter on all 4 sides (80px slot = 8 * 10, exact mip0..3 alignment)
export const FLORA_CELL_STRIDE_PX = FLORA_CELL_PX + FLORA_CELL_GUTTER_PX * 2; // 80px
const ATLAS_COLS = Math.floor(FLORA_ATLAS_PX / FLORA_CELL_STRIDE_PX);

type FloraRgb = readonly [number, number, number];

interface FloraSlotSpec {
  readonly id: FloraCellId;
  readonly x: number;
  readonly y: number;
}

const floraSlots = (ids: readonly FloraCellId[]): readonly FloraSlotSpec[] => {
  if (ids.length > ATLAS_COLS ** 2)
    throw new Error(`Flora atlas supports at most ${ATLAS_COLS ** 2} cells`);
  return ids.map((id, i) => ({
    id,
    x: (i % ATLAS_COLS) * FLORA_CELL_STRIDE_PX,
    y: Math.floor(i / ATLAS_COLS) * FLORA_CELL_STRIDE_PX,
  }));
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

const bleedCellRgb = (cell: Uint8Array, scratch: Uint8Array): Uint8Array => {
  const size = FLORA_CELL_STRIDE_PX;
  let src = cell;
  let dst = scratch;
  for (let pass = 0; pass < FLORA_CELL_GUTTER_PX; pass += 1) {
    // Fully overwrite the destination so no sample sees its own pass or a previous slot.
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const off = (y * size + x) * 4;
        const alpha = src[off + 3]!;
        const rgb = alpha === 0 ? averageNeighborRgb(src, x, y, size) : null;
        dst[off] = rgb?.[0] ?? src[off]!;
        dst[off + 1] = rgb?.[1] ?? src[off + 1]!;
        dst[off + 2] = rgb?.[2] ?? src[off + 2]!;
        dst[off + 3] = alpha;
      }
    }
    [src, dst] = [dst, src];
  }
  return src;
};

const blitSpriteProductToCell = (
  id: FloraCellId,
  sprite: SpriteProduct,
  cell: Uint8Array,
): void => {
  const { width, height, rgba } = sprite.raster;
  if (width !== FLORA_CELL_PX || height !== FLORA_CELL_PX) {
    throw new Error(
      `Flora sprite "${id}" must be ${FLORA_CELL_PX}x${FLORA_CELL_PX}, got ${width}x${height}`,
    );
  }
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
  const scratch = new Uint8Array(cell.length);
  const catalog = floraCatalog(getDefaultFloraSprites(), sprites);
  for (const slot of floraSlots([...catalog.keys()])) {
    const sprite = catalog.get(slot.id)!;
    blitSpriteProductToCell(slot.id, sprite, cell);
    const cellRgba = bleedCellRgb(cell, scratch);
    for (let y = 0; y < FLORA_CELL_STRIDE_PX; y += 1) {
      const srcOff = y * FLORA_CELL_STRIDE_PX * 4;
      const dstOff = ((slot.y + y) * FLORA_ATLAS_PX + slot.x) * 4;
      rgba.set(cellRgba.subarray(srcOff, srcOff + FLORA_CELL_STRIDE_PX * 4), dstOff);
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

const floraUvs = (ids: readonly FloraCellId[]) =>
  new Map(
    floraSlots(ids).map((slot) => [
      slot.id,
      [
        (slot.x + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
        (slot.y + FLORA_CELL_GUTTER_PX) / FLORA_ATLAS_PX + UV_EPS,
        (slot.x + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
        (slot.y + FLORA_CELL_GUTTER_PX + FLORA_CELL_PX) / FLORA_ATLAS_PX - UV_EPS,
      ] as const,
    ]),
  );

/** Uses the same resolved slot order as packing, including any project-only cells. */
export const floraSpriteUvs = (sprites: ReadonlyMap<FloraCellId, SpriteProduct>) =>
  floraUvs([...floraCatalog(getDefaultFloraSprites(), sprites).keys()]);
const standardUvs = floraUvs(FLORA_CELL_IDS);
export const floraCellUvRect = (id: FloraCellId): readonly [number, number, number, number] => {
  const uv = standardUvs.get(id);
  if (!uv) throw new Error(`Unknown flora cell ${id}`);
  return uv;
};
