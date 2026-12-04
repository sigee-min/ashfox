import type { SpriteLayer, SpriteMask, SpritePatch, SpriteStamp } from './contract';
import {
  failSprite,
  readAlphaOpt,
  readId,
  readInt,
  readList,
  readMirror,
  readPoint,
  readRecord,
  readShape,
  type RecordValue,
} from './readLayer';

/** Shared validation state passed across sprite mask, stamp, patch, and layer readers. */
export interface SpriteReadContext {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly materials: ReadonlySet<string>;
  readonly stamps: ReadonlyMap<string, SpriteStamp>;
  readonly palette: ReadonlyMap<string, string>;
}

const readRows = (
  file: string,
  value: unknown,
  pointer: string,
  pattern = /^[.a-zA-Z]+$/u,
): string[] => {
  const list = readList(file, value, pointer, 64);
  if (!list.length) failSprite(file, pointer, 'nonempty rows', value);
  let width = 0;
  list.forEach((row, index) => {
    if (
      typeof row !== 'string' ||
      !pattern.test(row) ||
      row.length === 0 ||
      row.length > 64 ||
      (index > 0 && row.length !== width)
    ) {
      failSprite(file, `${pointer}/${index}`, 'rectangular ASCII rows, width 1..64', row);
    }
    width = (row as string).length;
  });
  return list as string[];
};

const readBindings = (
  file: string,
  value: unknown,
  grid: readonly string[],
  palette: ReadonlyMap<string, string>,
  pointer: string,
): Readonly<Record<string, string>> => {
  const chars = [...new Set(grid.join('').replace(/\./g, ''))];
  const map = readRecord(file, value, pointer, chars);
  const result: Record<string, string> = {};
  for (const [key, colorId] of Object.entries(map)) {
    if (typeof colorId !== 'string' || !palette.has(colorId)) {
      failSprite(file, `${pointer}/${key}`, 'palette reference', colorId);
    }
    result[key] = colorId as string;
  }
  return Object.freeze(result);
};

// Surface channel rows: one base-36 digit per painted pixel, `.` exactly where `rows` is `.`.
const readSurfaceRows = (
  file: string,
  value: unknown,
  rows: readonly string[],
  pointer: string,
): readonly string[] | undefined => {
  if (value === undefined) return undefined;
  const grid = readRows(file, value, pointer, /^[.0-9a-z]+$/u);
  const aligned = (row: string, y: number) =>
    row.length === rows[y]?.length &&
    [...row].every((c, x) => (c === '.') === (rows[y]![x] === '.'));
  if (grid.length !== rows.length || !grid.every(aligned)) {
    failSprite(file, pointer, 'base-36 digits exactly where paint rows paint', grid);
  }
  return Object.freeze(grid);
};

const checkBounds = (
  file: string,
  grid: readonly string[],
  at: readonly [number, number],
  width: number,
  height: number,
  pointer: string,
): void => {
  if (at[0] + grid[0]!.length > width || at[1] + grid.length > height) {
    failSprite(file, pointer, 'rectangle inside canvas', at);
  }
};

/** Validates and indexes the `/masks` declarations of a Sprite v2 document. */
export const readMasks = (file: string, raw: unknown): ReadonlyMap<string, SpriteMask> => {
  const seen = new Map<string, SpriteMask>();
  readList(file, raw, '/masks', 64).forEach((entry, index) => {
    const pointer = `/masks/${index}`;
    const r = readRecord(file, entry, pointer);
    const id = readId(file, r.id, `${pointer}/id`);
    if (seen.has(id)) failSprite(file, `${pointer}/id`, 'unique id', id);
    if ('rows' in r) {
      readRecord(file, r, pointer, ['id', 'rows']);
      const rows = readRows(file, r.rows, `${pointer}/rows`, /^[.1]+$/u);
      if (!rows.join('').includes('1')) failSprite(file, pointer, 'occupied mask', 'empty');
      seen.set(id, { id, kind: 'rows', rows });
      return;
    }
    readRecord(file, r, pointer, ['id', 'width', 'height', 'shape'], ['mirror']);
    const width = readInt(file, r.width, `${pointer}/width`, 1, 64);
    const height = readInt(file, r.height, `${pointer}/height`, 1, 64);
    seen.set(id, {
      id,
      kind: 'shape',
      width,
      height,
      shape: readShape(file, r.shape, width, height, `${pointer}/shape`),
      mirror: readMirror(file, r.mirror, `${pointer}/mirror`),
    });
  });
  return seen;
};

/** Validates and indexes the `/stamps` declarations of a Sprite v2 document. */
export const readStamps = (file: string, raw: unknown): ReadonlyMap<string, SpriteStamp> => {
  const seen = new Map<string, SpriteStamp>();
  readList(file, raw, '/stamps', 64).forEach((entry, index) => {
    const pointer = `/stamps/${index}`;
    const r = readRecord(file, entry, pointer, ['id', 'rows', 'slots']);
    const id = readId(file, r.id, `${pointer}/id`);
    if (seen.has(id)) failSprite(file, `${pointer}/id`, 'unique id', id);
    const rows = readRows(file, r.rows, `${pointer}/rows`);
    const used = new Set(rows.join('').replace(/\./g, ''));
    const slots = readList(file, r.slots, `${pointer}/slots`, 52);
    if (
      slots.length !== used.size ||
      new Set(slots).size !== slots.length ||
      slots.some((slot) => typeof slot !== 'string' || !used.has(slot))
    ) {
      failSprite(file, `${pointer}/slots`, 'exact used characters', slots);
    }
    seen.set(id, { id, rows, slots: slots as string[] });
  });
  return seen;
};

/** Validates a detail patch anchored inside a `part` layer's mask bounds. */
export const readPatch = (
  ctx: SpriteReadContext,
  raw: unknown,
  mask: SpriteMask,
  pointer: string,
): SpritePatch => {
  const patch = readRecord(ctx.file, raw, pointer, ['id', 'at', 'rows', 'colors'], ['protect']);
  const id = readId(ctx.file, patch.id, `${pointer}/id`);
  const grid = readRows(ctx.file, patch.rows, `${pointer}/rows`);
  const at = readPoint(ctx.file, patch.at, `${pointer}/at`, 0, 63);
  const mw = mask.kind === 'rows' ? mask.rows[0]!.length : mask.width;
  const mh = mask.kind === 'rows' ? mask.rows.length : mask.height;
  if (at[0] + grid[0]!.length > mw || at[1] + grid.length > mh) {
    failSprite(ctx.file, pointer, 'patch inside part rectangle', at);
  }
  if (mask.kind === 'rows') {
    grid.forEach((row, y) => {
      [...row].forEach((ch, x) => {
        if (ch !== '.' && mask.rows[y + at[1]]![x + at[0]] !== '1') {
          failSprite(ctx.file, `${pointer}/rows/${y}/${x}`, 'patch inside mask', ch);
        }
      });
    });
  }
  return {
    id,
    at,
    rows: grid,
    colors: readBindings(ctx.file, patch.colors, grid, ctx.palette, `${pointer}/colors`),
    protect:
      patch.protect === undefined
        ? 1
        : readInt(ctx.file, patch.protect, `${pointer}/protect`, 0, 2),
  };
};

const readStampLayer = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  id: string,
  pointer: string,
): SpriteLayer => {
  readRecord(ctx.file, layer, pointer, ['id', 'op', 'stamp', 'at', 'flip', 'colors'], ['alpha']);
  const at = readPoint(ctx.file, layer.at, `${pointer}/at`, 0, 63);
  const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
  const stampName = typeof layer.stamp === 'string' ? layer.stamp : '';
  const stamp =
    ctx.stamps.get(stampName) ??
    failSprite(ctx.file, `${pointer}/stamp`, 'declared stamp', layer.stamp);
  checkBounds(ctx.file, stamp.rows, at, ctx.width, ctx.height, pointer);
  return {
    id,
    op: 'stamp',
    stamp: stampName,
    at,
    flip: readMirror(ctx.file, layer.flip, `${pointer}/flip`),
    colors: readBindings(ctx.file, layer.colors, stamp.rows, ctx.palette, `${pointer}/colors`),
    ...(alpha !== undefined ? { alpha } : {}),
  };
};

/** Validates raster-grid `paint`, `stamp`, and `erase` sprite layer operations. */
export const readPaintStampOrErase = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  id: string,
  op: 'paint' | 'stamp' | 'erase',
  pointer: string,
): SpriteLayer => {
  if (op === 'stamp') return readStampLayer(ctx, layer, id, pointer);
  if (op === 'erase' && 'shape' in layer) {
    readRecord(ctx.file, layer, pointer, ['id', 'op', 'shape']);
    return {
      id,
      op: 'erase',
      shape: readShape(ctx.file, layer.shape, ctx.width, ctx.height, `${pointer}/shape`),
    };
  }
  const req = op === 'paint' ? ['id', 'op', 'at', 'rows', 'colors'] : ['id', 'op', 'at', 'rows'];
  const opt = op === 'erase' ? [] : ['alpha', 'heights', 'roughness'];
  readRecord(ctx.file, layer, pointer, req, opt);
  const at = readPoint(ctx.file, layer.at, `${pointer}/at`, 0, 63);
  const rowPat = op === 'erase' ? /^[.1]+$/u : /^[.a-zA-Z]+$/u;
  const rows = readRows(ctx.file, layer.rows, `${pointer}/rows`, rowPat);
  checkBounds(ctx.file, rows, at, ctx.width, ctx.height, pointer);
  if (op === 'erase') return { id, op: 'erase', at, rows };
  const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
  const heights = readSurfaceRows(ctx.file, layer.heights, rows, `${pointer}/heights`);
  const roughness = readSurfaceRows(ctx.file, layer.roughness, rows, `${pointer}/roughness`);
  return {
    id,
    op: 'paint',
    at,
    rows,
    colors: readBindings(ctx.file, layer.colors, rows, ctx.palette, `${pointer}/colors`),
    ...(alpha !== undefined ? { alpha } : {}),
    ...(heights ? { heights } : {}),
    ...(roughness ? { roughness } : {}),
  };
};
