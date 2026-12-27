import { spriteNineSliceError } from '../../sdk/gameManifest';
import { relativeLuminance } from '../../textures/oklch';
import { readShape } from '../../textures/shape/readShape';
import {
  DEFAULT_SPRITE_SIZE,
  SPRITE_CANVAS_MAX,
  type Point,
  type CellOperation,
  type SpriteNineSlice,
  type SpriteProfile,
} from './contract';
import { spriteSchemas as schemas } from './schema';
import {
  failSprite,
  readId,
  readInt,
  readList,
  readNum,
  spriteBlock,
  spriteEnum,
  type RecordValue,
} from './readHelp';
import type { DeclSchema } from '@ashfox/internal-contracts';
const readPoint = (
  file: string,
  value: unknown,
  pointer: string,
  min = 0,
  maxX = SPRITE_CANVAS_MAX,
  maxY = maxX,
): Point => {
  const list = readList(file, value, pointer, 2);
  if (list.length !== 2) failSprite(file, pointer, '[x, y]', value);
  return [
    readNum(file, list[0], `${pointer}/0`, min, maxX),
    readNum(file, list[1], `${pointer}/1`, min, maxY),
  ];
};

export const readPixelSize = (
  file: string,
  value: unknown,
  pointer: string,
  min: number,
): Point => {
  const size = readPoint(file, value, pointer, min);
  if (!size.every(Number.isInteger)) failSprite(file, pointer, 'integer pixel size', value);
  return size;
};
export const readCell = (
  file: string,
  raw: unknown,
  w: number,
  h: number,
  at: string,
  budget: { remaining: number },
): CellOperation => {
  // Charge authored patch data before decoding rows, including rows supplied by designs.
  if (raw && typeof raw === 'object' && 'rows' in raw && Array.isArray(raw.rows)) {
    for (const row of raw.rows) if (typeof row === 'string') budget.remaining -= row.length;
    if (budget.remaining < 0) failSprite(file, at, 'bounded patch cells', raw.rows.length);
  }
  if (raw && typeof raw === 'object' && 'kind' in raw && raw.kind === 'disc') {
    const disc = spriteBlock(file, raw, at, schemas.disc);
    return {
      kind: 'disc',
      at: readPixelSize(file, disc.at, at + '/at', -256),
      size: readPixelSize(file, disc.size, at + '/size', 1),
    };
  }
  const s = readShape(file, raw, w, h, at);
  const pair = (x: number, y: number): Point => {
    if (!Number.isInteger(x) || !Number.isInteger(y))
      failSprite(file, at, 'integer cell coordinates', [x, y]);
    return [x, y];
  };
  switch (s.kind) {
    case 'rect':
      if (s.radius === undefined && s.chamfer === undefined && s.rotation === undefined)
        return { kind: s.kind, at: pair(s.x, s.y), size: pair(s.width, s.height) };
      break;
    case 'patch':
      return { kind: s.kind, at: pair(s.x, s.y), cells: s.cells, index: s.index };
    case 'polygon':
      if (s.radius === undefined)
        return { kind: s.kind, points: s.points.map(([x, y]) => pair(x, y)) };
      break;
    case 'line':
      if (s.thickness === 1) return { kind: s.kind, from: pair(s.x1, s.y1), to: pair(s.x2, s.y2) };
      break;
  }
  return failSprite(file, at, 'integer rect, disc, patch, polygon or one-cell line', s.kind);
};
/** Reads one list of declared resources whose ids are unique. */
export const readDeclared = <T>(
  file: string,
  raw: unknown,
  pointer: string,
  schema: DeclSchema,
  read: (record: RecordValue, pointer: string, id: string, earlier: ReadonlyMap<string, T>) => T,
): ReadonlyMap<string, T> => {
  const declared = new Map<string, T>();
  readList(file, raw, pointer, 64).forEach((entry, index) => {
    const at = `${pointer}/${index}`;
    const record = spriteBlock(file, entry, at, schema);
    const id = readId(file, record.id, `${at}/id`);
    if (declared.has(id)) failSprite(file, `${at}/id`, 'unique id', id);
    declared.set(id, read(record, at, id, declared));
  });
  return declared;
};

export function readSpriteRamp(file: string, raw: unknown, key: string) {
  const list = readList(file, raw, key, 8);
  if (list.length < 4) failSprite(file, key, '4–8 exact colors', list.length);
  let prior = -Infinity;
  return list.map((v, i) => {
    if (typeof v !== 'string' || !/^#[0-9a-f]{6}$/i.test(v))
      return failSprite(file, key + '/' + i, '#RRGGBB', v);
    const lum = relativeLuminance(v);
    if (lum - prior < 8 / 255 - 1e-12)
      failSprite(file, key + '/' + i, 'ascending stops separated by at least 8/255', v);
    prior = lum;
    return v;
  });
}

export const readMaterials = (file: string, raw: unknown) =>
  readDeclared(file, raw, '/materials', schemas.material, (r, at, id) => {
    const ramp = readSpriteRamp(file, r.ramp, at + '/ramp');
    const opacity =
      r.opacity === undefined ? 1 : readNum(file, r.opacity, at + '/opacity', 0.25, 1);
    return { id, ramp, opacity };
  });
export const readFinishes = (file: string, raw: unknown) =>
  readDeclared(file, raw, '/finishes', schemas.finish, (r, at) => ({
    top: readInt(file, r.top, at + '/top', 0, 7),
    shadow: readInt(file, r.shadow, at + '/shadow', 0, 7),
  }));
export const readMasks = (file: string, raw: unknown, budget: { remaining: number }) =>
  readDeclared(file, raw, '/masks', schemas.mask, (r, at) => {
    const [w, h] = readPixelSize(file, r.size, at + '/size', 1);
    const list = readList(file, r.shapes, at + '/shapes', 32);
    if (!list.length) failSprite(file, at, 'nonempty mask', 0);
    return list.map((v, i) => {
      const ptr = at + '/shapes/' + i;
      const rec = spriteBlock(file, v, ptr, schemas.maskShape);
      const subtract =
        rec.mode !== undefined &&
        spriteEnum(file, rec.mode, ptr + '/mode', ['add', 'subtract']) === 'subtract';
      const tone =
        rec.tone === undefined ? undefined : readInt(file, rec.tone, ptr + '/tone', 0, 7);
      return { ...readCell(file, rec.shape, w, h, ptr + '/shape', budget), subtract, tone };
    });
  });
export const freezeSpriteDoc = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeSpriteDoc);
    Object.freeze(value);
  }
  return value;
};

export const readCanvasDims = (file: string, raw: unknown): readonly [number, number] => {
  if (raw === undefined) return [DEFAULT_SPRITE_SIZE, DEFAULT_SPRITE_SIZE];
  return readPixelSize(file, raw, '/item/canvas', 1);
};
export const readNineSlice = (
  file: string,
  raw: unknown,
  profile: SpriteProfile,
  width: number,
  height: number,
): SpriteNineSlice | undefined => {
  if (raw === undefined) {
    if (profile === 'ui_9slice') {
      failSprite(
        file,
        '/item/slice',
        'slice = (left, right, top, bottom) for profile = ui_9slice',
        'missing',
      );
    }
    return undefined;
  }
  if (profile !== 'ui_9slice') {
    failSprite(file, '/item/slice', 'slice only allowed when profile = ui_9slice', profile);
  }
  const candidate = Array.isArray(raw)
    ? raw.length === 4
      ? { left: raw[0], right: raw[1], top: raw[2], bottom: raw[3] }
      : failSprite(file, '/item/slice', '(left, right, top, bottom)', raw)
    : (() => {
        const rec = spriteBlock(file, raw, '/item/slice', schemas.slice);
        return { left: rec.left, right: rec.right, top: rec.top, bottom: rec.bottom };
      })();
  const err = spriteNineSliceError(candidate, { width, height }, '/item/slice');
  if (err !== null) {
    failSprite(file, '/item/slice', err, raw);
  }
  return {
    left: Number(candidate.left),
    right: Number(candidate.right),
    top: Number(candidate.top),
    bottom: Number(candidate.bottom),
  };
};
