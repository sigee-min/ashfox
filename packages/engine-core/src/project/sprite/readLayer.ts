import { declarationSchemas } from '../program/syntax/schemas';
import { spriteNineSliceError } from '../../sdk/gameManifest';
import { RAMP_PRESETS, relativeLuminance, type RampPreset } from '../../textures/oklch';
import {
  DEFAULT_SPRITE_SIZE,
  DISABLED_GRAIN,
  LIGHTS,
  SPRITE_SIZES,
  type LightDirection,
  type MirrorMode,
  type Point,
  type SpriteFinish,
  type SpriteGrain,
  type SpriteMask,
  type SpriteMaterial,
  type SpriteNineSlice,
  type SpriteProfile,
  type SpriteShade,
} from './contract';
import {
  failSprite,
  readBool,
  spriteEnum,
  readId,
  readInt,
  readList,
  readNum,
  spriteObject,
  spriteBlock,
  type RecordValue,
} from './readHelp';
import type { DeclSchema } from '@ashfox/internal-contracts';
import { readShape } from '../../textures/shape/readShape';
import { readFinish } from './readFinish';

export {
  failSprite,
  readBool,
  spriteEnum,
  readId,
  readInt,
  readList,
  readNum,
  spriteObject,
  spriteBlock,
  type RecordValue,
};

export const readPoint = (
  file: string,
  value: unknown,
  pointer: string,
  min = 0,
  maxX = 256,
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
export const readMirror = (file: string, raw: unknown, pointer: string): MirrorMode =>
  raw === undefined ? 'none' : spriteEnum(file, raw, pointer, ['none', 'x', 'y', 'xy']);

type FinishTable = ReadonlyMap<string, SpriteFinish>;

const readShadeAxis = (
  file: string,
  raw: unknown,
  maxW: number,
  maxH: number,
  pointer: string,
): readonly [Point, Point] => {
  const axis = readList(file, raw, pointer, 2);
  if (axis.length !== 2) failSprite(file, pointer, 'two points', axis);
  const points: readonly [Point, Point] = [
    readPoint(file, axis[0], `${pointer}/0`, -maxW, maxW * 2, maxH * 2),
    readPoint(file, axis[1], `${pointer}/1`, -maxW, maxW * 2, maxH * 2),
  ];
  if (points[0][0] === points[1][0] && points[0][1] === points[1][1]) {
    failSprite(file, pointer, 'distinct points', axis);
  }
  return points;
};

const readLitShadeFields = (
  file: string,
  s: RecordValue,
  maxW: number,
  maxH: number,
  pointer: string,
  axisRequired: boolean,
  finish: SpriteFinish | undefined,
) => {
  const axisOptional = !axisRequired && finish?.spine !== undefined;
  const supportsBevelWidth = Boolean(finish?.spine ?? finish?.bevel ?? finish?.band);
  spriteBlock(
    file,
    s,
    pointer,
    declarationSchemas.sprite.lit(axisRequired, axisOptional, supportsBevelWidth),
  );
  const light = spriteEnum(
    file,
    s.light,
    `${pointer}/light`,
    Object.keys(LIGHTS) as LightDirection[],
  );
  const contrast = readInt(file, s.contrast, `${pointer}/contrast`, 0, 3);
  const specular =
    s.specular === undefined ? 0 : readInt(file, s.specular, `${pointer}/specular`, 0, 2);
  const bevelWidth =
    s.bevel_width === undefined
      ? undefined
      : readNum(file, s.bevel_width, `${pointer}/bevel_width`, 0.5, Math.max(maxW, maxH));
  const points =
    s.axis === undefined ? undefined : readShadeAxis(file, s.axis, maxW, maxH, `${pointer}/axis`);
  return {
    light,
    contrast,
    specular,
    ...(bevelWidth !== undefined ? { bevel_width: bevelWidth } : {}),
    ...(points ? { axis: points } : {}),
  };
};

export const readShade = (
  { file, finishes }: { readonly file: string; readonly finishes: FinishTable },
  raw: unknown,
  maxW: number,
  maxH: number,
  pointer: string,
): SpriteShade => {
  const s = spriteObject(file, raw, pointer);
  const form = spriteEnum(file, s.form, `${pointer}/form`, [
    'flat',
    'round',
    'bevel',
    'cylinder',
    'facet',
  ]);
  const finish =
    s.finish === undefined
      ? undefined
      : (finishes.get(String(s.finish)) ??
        failSprite(file, `${pointer}/finish`, 'declared finish', s.finish));
  if (form === 'flat') {
    if (!finish) {
      spriteBlock(file, s, pointer, declarationSchemas.sprite.flat);
      return { form };
    }
    const lit = readLitShadeFields(file, s, maxW, maxH, pointer, false, finish);
    return { form, finish: finish.id, ...lit };
  }
  const axisRequired = form === 'bevel' || form === 'cylinder';
  return {
    form,
    ...(finish ? { finish: finish.id } : {}),
    ...readLitShadeFields(file, s, maxW, maxH, pointer, axisRequired, finish),
  };
};

export const readGrain = (file: string, raw: unknown, pointer: string): SpriteGrain => {
  if (raw === undefined) return DISABLED_GRAIN;
  const g = spriteObject(file, raw, pointer);
  const mode = spriteEnum(file, g.mode, `${pointer}/mode`, [
    'none',
    'clustered',
    'soft',
    'directional',
  ]);
  spriteBlock(file, g, pointer, declarationSchemas.sprite.grain(mode));
  const axis =
    mode === 'directional'
      ? spriteEnum(file, g.axis, `${pointer}/axis`, ['horizontal', 'vertical', 'diagonal'])
      : undefined;
  const amount = readInt(file, g.amount, `${pointer}/amount`, 0, 2);
  const seed = readInt(file, g.seed, `${pointer}/seed`, 0, 0xffffffff);
  if (mode === 'none' && amount === 0 && seed === 0) return DISABLED_GRAIN;
  return {
    mode,
    ...(axis ? { axis } : {}),
    amount,
    seed,
  };
};

const readColor = (file: string, value: unknown, pointer: string): string => {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/iu.test(value)) {
    failSprite(file, pointer, '#RRGGBB', value);
  }
  return (value as string).toLowerCase();
};

export const readAlphaOpt = (file: string, value: unknown, pointer: string): number | undefined =>
  value === undefined ? undefined : readNum(file, value, pointer, 0, 1);

export const readFeatherOpt = (
  file: string,
  value: unknown,
  pointer: string,
): number | undefined => (value === undefined ? undefined : readNum(file, value, pointer, 0, 48));

const readMaterialRamp = (file: string, raw: unknown, pointer: string): SpriteMaterial['ramp'] => {
  const ramp = spriteObject(file, raw, pointer);
  const mode = spriteEnum(file, ramp.mode, `${pointer}/mode`, ['explicit', 'auto']);
  if (mode === 'auto') {
    spriteBlock(file, ramp, pointer, declarationSchemas.sprite.auto);
    return {
      mode: 'auto',
      base: readColor(file, ramp.base, `${pointer}/base`),
      preset: spriteEnum(file, ramp.preset, `${pointer}/preset`, RAMP_PRESETS) as RampPreset,
    };
  }
  spriteBlock(file, ramp, pointer, declarationSchemas.sprite.explicit);
  const colors = readList(file, ramp.colors, `${pointer}/colors`, 5).map((entry, idx) =>
    readColor(file, entry, `${pointer}/colors/${idx}`),
  );
  if (colors.length !== 3 && colors.length !== 5) {
    failSprite(file, `${pointer}/colors`, '3 or 5 colors', colors.length);
  }
  const lums = colors.map(relativeLuminance);
  for (let i = 1; i < lums.length; i += 1) {
    if (lums[i]! < lums[i - 1]!) {
      failSprite(file, `${pointer}/colors`, 'nondecreasing luminance', colors);
    }
  }
  if (lums[0] === lums[lums.length - 1]) {
    failSprite(file, `${pointer}/colors`, 'distinct shadow and highlight luminance', colors);
  }
  return {
    mode: 'explicit',
    colors:
      colors.length === 3
        ? ([colors[0]!, colors[1]!, colors[2]!] as const)
        : ([colors[0]!, colors[1]!, colors[2]!, colors[3]!, colors[4]!] as const),
  };
};

/** Reads one list of declared resources whose ids are unique. */
const readDeclared = <T>(
  file: string,
  raw: unknown,
  pointer: string,
  schema: DeclSchema,
  read: (record: RecordValue, pointer: string, id: string) => T,
): ReadonlyMap<string, T> => {
  const declared = new Map<string, T>();
  readList(file, raw, pointer, 64).forEach((entry, index) => {
    const at = `${pointer}/${index}`;
    const record = spriteBlock(file, entry, at, schema);
    const id = readId(file, record.id, `${at}/id`);
    if (declared.has(id)) failSprite(file, `${at}/id`, 'unique id', id);
    declared.set(id, read(record, at, id));
  });
  return declared;
};

export const readMaterials = (file: string, raw: unknown): readonly SpriteMaterial[] => [
  ...readDeclared(file, raw, '/materials', declarationSchemas.sprite.material, (r, at, id) => ({
    id,
    ramp: readMaterialRamp(file, r.ramp, `${at}/ramp`),
  })).values(),
];

export const readFinishes = (file: string, raw: unknown): ReadonlyMap<string, SpriteFinish> =>
  readDeclared(file, raw, '/finishes', declarationSchemas.sprite.finish, (record, at, id) =>
    readFinish(file, record, at, id),
  );

export const readMasks = (file: string, raw: unknown): ReadonlyMap<string, SpriteMask> =>
  readDeclared(file, raw, '/masks', declarationSchemas.sprite.mask, (r, pointer, id) => {
    const [width, height] = readPixelSize(file, r.size, pointer + '/size', 1);
    const rawShapes =
      r.shapes !== undefined
        ? readList(file, r.shapes, `${pointer}/shapes`, 32)
        : r.shape !== undefined
          ? [{ shape: r.shape, mode: 'add' }]
          : failSprite(file, pointer, 'shape or shapes in analytical mask', Object.keys(r));
    if (rawShapes.length === 0) failSprite(file, `${pointer}/shapes`, 'nonempty shapes', 0);
    const shapes = rawShapes.map((item, sIdx) =>
      readMaskShapeEntry(file, item, width, height, `${pointer}/shapes/${sIdx}`),
    );
    return { id, width, height, shapes, mirror: readMirror(file, r.mirror, `${pointer}/mirror`) };
  });

const readMaskShapeEntry = (
  file: string,
  item: unknown,
  width: number,
  height: number,
  sPtr: string,
): SpriteMask['shapes'][number] => {
  const rec = spriteObject(file, item, sPtr);
  if (!('shape' in rec)) {
    return { shape: readShape(file, rec, width, height, sPtr), mode: 'add' };
  }
  spriteBlock(file, rec, sPtr, declarationSchemas.sprite.maskShape);
  const mode =
    rec.mode === undefined
      ? 'add'
      : spriteEnum(file, rec.mode, `${sPtr}/mode`, ['add', 'subtract']);
  return { shape: readShape(file, rec.shape, width, height, `${sPtr}/shape`), mode };
};

export const freezeSpriteDoc = <T>(value: T): T => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freezeSpriteDoc);
    Object.freeze(value);
  }
  return value;
};

export const readCanvasDims = (file: string, raw: unknown): readonly [number, number] => {
  if (raw === undefined) return [DEFAULT_SPRITE_SIZE, DEFAULT_SPRITE_SIZE];
  const list = readList(file, raw, '/item/canvas', 2);
  if (
    list.length !== 2 ||
    !SPRITE_SIZES.has(list[0] as number) ||
    !SPRITE_SIZES.has(list[1] as number) ||
    list[0] !== list[1]
  ) {
    failSprite(file, '/item/canvas', 'square [64,64] | [128,128] | [256,256]', raw);
  }
  return [list[0] as number, list[1] as number];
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
        const rec = spriteBlock(file, raw, '/item/slice', declarationSchemas.sprite.slice);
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
