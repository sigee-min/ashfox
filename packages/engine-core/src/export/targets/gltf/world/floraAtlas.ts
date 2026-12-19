import { padCutoutCell, visitNearest } from '../../../../textures/procedural/cutout';
import type { SpriteProduct } from '../../../../compiler/sprite/contract';
import {
  assertFloraCanvas,
  assertFloraCapacity,
  FLORA_ATLAS_CAPACITY,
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
import { compileWorkspaceSprite } from '../../../../compiler/directory/sprite';
import { createSpriteWorkspaceCache } from '../../../../compiler/directory/workspace';
import { readEmbeddedSource } from '../../../../sdk/library';
import { encodeAtlasPng } from '../material/atlasPack';
import type { WorldAtlasPng } from './worldAtlasCustom';

export { FLORA_CELL_PX, FLORA_ATLAS_PX, FLORA_CELL_GUTTER_PX, FLORA_CELL_STRIDE_PX };

const NORMAL_BEVEL_PX = 10.0;
const NORMAL_STRENGTH = 1.25;
const MICRO_RELIEF_GAIN = 0.12;
const ROOT_AO_MIN = 0.58;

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

const dilateRgb = (
  rgba: Uint8Array,
  size: number,
  covered: (i: number) => boolean,
  fallback: readonly [number, number, number],
): void => {
  const any = visitNearest(size, covered, (i, nearest) => {
    const dst = i * 4;
    const src = nearest * 4;
    rgba[dst] = rgba[src]!;
    rgba[dst + 1] = rgba[src + 1]!;
    rgba[dst + 2] = rgba[src + 2]!;
  });
  if (!any) {
    for (let i = 0; i < size * size; i += 1) {
      rgba[i * 4] = fallback[0];
      rgba[i * 4 + 1] = fallback[1];
      rgba[i * 4 + 2] = fallback[2];
      rgba[i * 4 + 3] = 255;
    }
  }
};

/** Exact Euclidean distance to the nearest uncovered pixel inside the padded slot. */
const computeInsideDistance = (alphaCell: Uint8Array, size: number): Float32Array => {
  const dist = new Float32Array(size * size);
  visitNearest(
    size,
    (i) => alphaCell[i * 4 + 3]! < 128,
    (i, nearest) => {
      const x = i % size;
      const y = (i - x) / size;
      const nx = nearest % size;
      const ny = (nearest - nx) / size;
      dist[i] = Math.hypot(x - nx, y - ny);
    },
  );
  return dist;
};

const pixelLuma = (cell: Uint8Array, i: number): number =>
  (0.2126 * cell[i * 4]! + 0.7152 * cell[i * 4 + 1]! + 0.0722 * cell[i * 4 + 2]!) / 255;

const buildNormalAndOrmCells = (
  albedoCell: Uint8Array,
  normalCell: Uint8Array,
  ormCell: Uint8Array,
  size: number,
): void => {
  const dist = computeInsideDistance(albedoCell, size);
  const rawHeight = new Float32Array(size * size);
  const covered = (i: number): boolean => albedoCell[i * 4 + 3]! >= 128;
  for (let i = 0; i < size * size; i += 1) {
    const bevel = Math.sqrt(Math.min(1, dist[i]! / NORMAL_BEVEL_PX));
    rawHeight[i] = covered(i) ? bevel + pixelLuma(albedoCell, i) * MICRO_RELIEF_GAIN : 0;
  }
  const height = new Float32Array(size * size);
  for (let y = 0; y < size; y += 1) {
    const y0 = Math.max(0, y - 1);
    const y1 = Math.min(size - 1, y + 1);
    for (let x = 0; x < size; x += 1) {
      const i = y * size + x;
      if (!covered(i)) continue;
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(size - 1, x + 1);
      height[i] =
        (rawHeight[i]! * 2 +
          rawHeight[y * size + x0]! +
          rawHeight[y * size + x1]! +
          rawHeight[y0 * size + x]! +
          rawHeight[y1 * size + x]!) /
        6;
    }
  }
  const innerSpan = Math.max(1, FLORA_CELL_PX - 1);
  for (let y = 0; y < size; y += 1) {
    const localY = Math.max(0, Math.min(innerSpan, y - FLORA_CELL_GUTTER_PX));
    const tipFrac = 1 - localY / innerSpan;
    for (let x = 0; x < size; x += 1) {
      const i = y * size + x;
      const o = i * 4;
      if (!covered(i)) {
        normalCell[o] = 128;
        normalCell[o + 1] = 128;
        normalCell[o + 2] = 255;
        normalCell[o + 3] = 255;
        ormCell[o] = 255;
        ormCell[o + 1] = 196;
        ormCell[o + 2] = 0;
        ormCell[o + 3] = 255;
        continue;
      }
      const x0 = Math.max(0, x - 1);
      const x1 = Math.min(size - 1, x + 1);
      const y0 = Math.max(0, y - 1);
      const y1 = Math.min(size - 1, y + 1);
      const gx = (height[y * size + x1]! - height[y * size + x0]!) * 0.5 * NORMAL_STRENGTH;
      // OpenGL/glTF tangent space uses +Y up while image rows increase downward.
      const gy = -(height[y1 * size + x]! - height[y0 * size + x]!) * 0.5 * NORMAL_STRENGTH;
      const invLen = 1 / Math.hypot(gx, gy, 1);
      normalCell[o] = Math.max(0, Math.min(255, Math.round((-gx * invLen * 0.5 + 0.5) * 255)));
      normalCell[o + 1] = Math.max(0, Math.min(255, Math.round((-gy * invLen * 0.5 + 0.5) * 255)));
      normalCell[o + 2] = Math.max(0, Math.min(255, Math.round((invLen * 0.5 + 0.5) * 255)));
      normalCell[o + 3] = 255;
      const bevel = Math.min(1, dist[i]! / NORMAL_BEVEL_PX);
      const lum = pixelLuma(albedoCell, i);
      const ao = Math.max(
        0.55,
        Math.min(1, (ROOT_AO_MIN + (1 - ROOT_AO_MIN) * tipFrac) * (0.86 + 0.14 * bevel)),
      );
      const rough = Math.max(0.52, Math.min(0.88, 0.8 - 0.18 * tipFrac - 0.08 * lum));
      ormCell[o] = Math.round(ao * 255);
      ormCell[o + 1] = Math.round(rough * 255);
      ormCell[o + 2] = 0;
      ormCell[o + 3] = 255;
    }
  }
  dilateRgb(normalCell, size, covered, [128, 128, 255]);
  dilateRgb(ormCell, size, covered, [255, 196, 0]);
};

const preserveAlphaCoverage = (cell: Uint8Array, size: number): void => {
  for (let i = 0; i < size * size; i += 1) {
    const a = cell[i * 4 + 3]!;
    if (a > 0 && a < 255) {
      const norm = a / 255;
      // Mild power lift preserves thin blade silhouette area under bilinear mip filtering.
      cell[i * 4 + 3] = Math.min(255, Math.round(Math.pow(norm, 0.78) * 255));
    }
  }
};

const blitCellToAtlas = (src: Uint8Array, dst: Uint8Array, slotX: number, slotY: number): void => {
  const rowBytes = FLORA_CELL_STRIDE_PX * 4;
  for (let y = 0; y < FLORA_CELL_STRIDE_PX; y += 1) {
    const srcOff = y * rowBytes;
    const dstOff = ((slotY + y) * FLORA_ATLAS_PX + slotX) * 4;
    dst.set(src.subarray(srcOff, srcOff + rowBytes), dstOff);
  }
};

type FloraEntry = SpriteProduct | (() => SpriteProduct);

interface FloraPbrAtlasSet {
  readonly basePng: Uint8Array;
  readonly normalPng: Uint8Array;
  readonly ormPng: Uint8Array;
}

const packFloraPbrAtlases = (catalog: ReadonlyMap<FloraCellId, FloraEntry>): FloraPbrAtlasSet => {
  assertFloraCapacity(catalog.size);
  const atlasBytes = FLORA_ATLAS_PX * FLORA_ATLAS_PX * 4;
  const baseRgba = new Uint8Array(atlasBytes);
  const normalRgba = new Uint8Array(atlasBytes);
  const ormRgba = new Uint8Array(atlasBytes);
  for (let i = 0; i < FLORA_ATLAS_PX * FLORA_ATLAS_PX; i += 1) {
    normalRgba[i * 4] = 128;
    normalRgba[i * 4 + 1] = 128;
    normalRgba[i * 4 + 2] = 255;
    normalRgba[i * 4 + 3] = 255;
    ormRgba[i * 4] = 255;
    ormRgba[i * 4 + 1] = 196;
    ormRgba[i * 4 + 2] = 0;
    ormRgba[i * 4 + 3] = 255;
  }
  const cellBytes = FLORA_CELL_STRIDE_PX ** 2 * 4;
  const albedoCell = new Uint8Array(cellBytes);
  const normalCell = new Uint8Array(cellBytes);
  const ormCell = new Uint8Array(cellBytes);
  let index = 0;
  for (const [id, entry] of catalog) {
    const slot = floraSlot(id, index++);
    const sprite = typeof entry === 'function' ? entry() : entry;
    blitSpriteProductToCell(slot.id, sprite, albedoCell);
    preserveAlphaCoverage(albedoCell, FLORA_CELL_STRIDE_PX);
    padCutoutCell(albedoCell, FLORA_CELL_STRIDE_PX);
    buildNormalAndOrmCells(albedoCell, normalCell, ormCell, FLORA_CELL_STRIDE_PX);
    blitCellToAtlas(albedoCell, baseRgba, slot.x, slot.y);
    blitCellToAtlas(normalCell, normalRgba, slot.x, slot.y);
    blitCellToAtlas(ormCell, ormRgba, slot.x, slot.y);
  }
  return {
    basePng: encodeAtlasPng(FLORA_ATLAS_PX, FLORA_ATLAS_PX, baseRgba),
    normalPng: encodeAtlasPng(FLORA_ATLAS_PX, FLORA_ATLAS_PX, normalRgba),
    ormPng: encodeAtlasPng(FLORA_ATLAS_PX, FLORA_ATLAS_PX, ormRgba),
  };
};

interface FloraAtlasArtifacts {
  readonly base: WorldAtlasPng;
  readonly normal: WorldAtlasPng;
  readonly orm: WorldAtlasPng;
}

export const createFloraPbrAtlasBuilder = (compile: typeof compileWorkspaceSprite) => {
  const getDefaults = createLazyValue(() => createDefaultFloraSprites(compile));
  const getDefaultSet = createLazyValue<FloraAtlasArtifacts>(() => {
    const set = packFloraPbrAtlases(getDefaults());
    return {
      base: { bytes: set.basePng, ownership: 'retained' },
      normal: { bytes: set.normalPng, ownership: 'retained' },
      orm: { bytes: set.ormPng, ownership: 'retained' },
    };
  });
  return (
    sprites?: ReadonlyMap<FloraCellId, SpriteProduct>,
    cells?: readonly string[],
  ): FloraAtlasArtifacts => {
    const defaults = getDefaults();
    if (!sprites?.size && (!cells || cells.length === defaults.size)) return getDefaultSet();
    const catalog = floraCatalog<FloraEntry>(defaults, sprites ?? new Map());
    const set = packFloraPbrAtlases(
      cells ? new Map(cells.map((id) => [id, catalog.get(id)!])) : catalog,
    );
    return {
      base: { bytes: set.basePng, ownership: 'disposable' },
      normal: { bytes: set.normalPng, ownership: 'disposable' },
      orm: { bytes: set.ormPng, ownership: 'disposable' },
    };
  };
};

const UV_EPS = 0.5 / FLORA_ATLAS_PX;

const slots = Array.from({ length: FLORA_ATLAS_CAPACITY }, (_, i) => floraSlot('', i)).map(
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
