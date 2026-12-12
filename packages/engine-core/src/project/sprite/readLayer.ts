import { spriteNineSliceError } from '../../sdk/gameManifest';
import { RAMP_PRESETS, relativeLuminance, type RampPreset } from '../../textures/oklch';
import {
  DEFAULT_SPRITE_SIZE,
  DISABLED_GRAIN,
  LIGHTS,
  SHADE_MODELS,
  SPRITE_SIZES,
  type LightDirection,
  type LitSpriteShade,
  type MirrorMode,
  type Point,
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
  readChoice,
  readId,
  readInt,
  readList,
  readNum,
  readRecord,
  type RecordValue,
} from './readHelp';
import { readShape } from '../../textures/shape/readShape';

export {
  failSprite,
  readBool,
  readChoice,
  readId,
  readInt,
  readList,
  readNum,
  readRecord,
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

export const readMirror = (file: string, raw: unknown, pointer: string): MirrorMode =>
  raw === undefined ? 'none' : readChoice(file, raw, pointer, ['none', 'x', 'y', 'xy']);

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
  model: LitSpriteShade['model'],
) => {
  const axisOptional = !axisRequired && (model === 'metal' || model === 'blade');
  const supportsBevelWidth =
    model === 'metal' ||
    model === 'blade' ||
    model === 'emboss' ||
    model === 'gold' ||
    model === 'ui_9slice';
  readRecord(
    file,
    s,
    pointer,
    axisRequired ? ['form', 'light', 'contrast', 'axis'] : ['form', 'light', 'contrast'],
    [
      'model',
      'specular',
      ...(axisOptional ? ['axis'] : []),
      ...(supportsBevelWidth ? ['bevel_width'] : []),
    ],
  );
  const light = readChoice(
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
  file: string,
  raw: unknown,
  maxW: number,
  maxH: number,
  pointer: string,
): SpriteShade => {
  const s = readRecord(file, raw, pointer);
  const form = readChoice(file, s.form, `${pointer}/form`, [
    'flat',
    'round',
    'bevel',
    'cylinder',
    'facet',
  ]);
  const model =
    s.model === undefined ? undefined : readChoice(file, s.model, `${pointer}/model`, SHADE_MODELS);
  if (form === 'flat') {
    if (model === undefined || model === 'standard') {
      readRecord(file, s, pointer, ['form'], ['model']);
      return model ? { form, model } : { form };
    }
    return { form, model, ...readLitShadeFields(file, s, maxW, maxH, pointer, false, model) };
  }
  const axisRequired = form === 'bevel' || form === 'cylinder';
  return {
    form,
    ...(model ? { model } : {}),
    ...readLitShadeFields(file, s, maxW, maxH, pointer, axisRequired, model),
  };
};

export const readGrain = (file: string, raw: unknown, pointer: string): SpriteGrain => {
  if (raw === undefined) return DISABLED_GRAIN;
  const g = readRecord(file, raw, pointer);
  const mode = readChoice(file, g.mode, `${pointer}/mode`, [
    'none',
    'clustered',
    'soft',
    'directional',
  ]);
  readRecord(
    file,
    g,
    pointer,
    mode === 'directional' ? ['mode', 'axis', 'amount', 'seed'] : ['mode', 'amount', 'seed'],
  );
  const axis =
    mode === 'directional'
      ? readChoice(file, g.axis, `${pointer}/axis`, ['horizontal', 'vertical', 'diagonal'])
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
  const ramp = readRecord(file, raw, pointer);
  const mode = readChoice(file, ramp.mode, `${pointer}/mode`, ['explicit', 'auto']);
  if (mode === 'auto') {
    readRecord(file, ramp, pointer, ['mode', 'base', 'preset']);
    return {
      mode: 'auto',
      base: readColor(file, ramp.base, `${pointer}/base`),
      preset: readChoice(file, ramp.preset, `${pointer}/preset`, RAMP_PRESETS) as RampPreset,
    };
  }
  readRecord(file, ramp, pointer, ['mode', 'colors']);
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

export const readMaterials = (file: string, raw: unknown): readonly SpriteMaterial[] => {
  const seen = new Set<string>();
  return readList(file, raw, '/materials', 64).map((entry, index) => {
    const pointer = `/materials/${index}`;
    const r = readRecord(file, entry, pointer, ['id', 'ramp']);
    const id = readId(file, r.id, `${pointer}/id`);
    if (seen.has(id)) failSprite(file, `${pointer}/id`, 'unique id', id);
    seen.add(id);
    return { id, ramp: readMaterialRamp(file, r.ramp, `${pointer}/ramp`) };
  });
};

export const readMasks = (file: string, raw: unknown): ReadonlyMap<string, SpriteMask> => {
  const seen = new Map<string, SpriteMask>();
  readList(file, raw, '/masks', 64).forEach((entry, index) => {
    const pointer = `/masks/${index}`;
    const r = readRecord(
      file,
      entry,
      pointer,
      ['id', 'width', 'height'],
      ['shape', 'shapes', 'mirror'],
    );
    const id = readId(file, r.id, `${pointer}/id`);
    if (seen.has(id)) failSprite(file, `${pointer}/id`, 'unique id', id);
    const width = readInt(file, r.width, `${pointer}/width`, 1, 256);
    const height = readInt(file, r.height, `${pointer}/height`, 1, 256);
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
    seen.set(id, {
      id,
      width,
      height,
      shapes,
      mirror: readMirror(file, r.mirror, `${pointer}/mirror`),
    });
  });
  return seen;
};

const readMaskShapeEntry = (
  file: string,
  item: unknown,
  width: number,
  height: number,
  sPtr: string,
): SpriteMask['shapes'][number] => {
  const rec = readRecord(file, item, sPtr);
  if (!('shape' in rec)) {
    return { shape: readShape(file, rec, width, height, sPtr), mode: 'add' };
  }
  readRecord(file, rec, sPtr, ['shape'], ['mode']);
  const mode =
    rec.mode === undefined
      ? 'add'
      : readChoice(file, rec.mode, `${sPtr}/mode`, ['add', 'subtract']);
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
        const rec = readRecord(file, raw, '/item/slice', ['left', 'right', 'top', 'bottom']);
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
