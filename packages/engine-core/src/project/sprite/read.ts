import {
  SPRITE_PROFILES,
  type SpriteDocument,
  type SpriteLayer,
  type SpriteMask,
} from './contract';
import {
  failSprite,
  freezeSpriteDoc,
  readAlphaOpt,
  readBool,
  readCanvasDims,
  readChoice,
  readFeatherOpt,
  readGrain,
  readId,
  readInt,
  readList,
  readMasks,
  readMaterials,
  readMirror,
  readNineSlice,
  readNum,
  readPaletteMap,
  readPoint,
  readRecord,
  readShade,
  type RecordValue,
} from './readLayer';
import { readPattern } from './readPattern';
import { readShape } from './readShape';

interface SpriteReadContext {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly materials: ReadonlySet<string>;
  readonly palette: ReadonlyMap<string, string>;
  readonly priorClipTargets: Set<string>;
}

const readMatRef = (ctx: SpriteReadContext, val: unknown, pointer: string): string => {
  if (typeof val !== 'string' || !ctx.materials.has(val)) {
    failSprite(ctx.file, pointer, 'declared material', val);
  }
  return val as string;
};

const readClipRef = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  pointer: string,
): { readonly clip_to?: string; readonly inset?: number } => {
  const clipToRaw = layer.clip_to;
  const insetRaw = layer.inset;
  if (clipToRaw === undefined) {
    if (insetRaw !== undefined) {
      failSprite(ctx.file, `${pointer}/inset`, 'omit inset unless clip_to is set', insetRaw);
    }
    return {};
  }
  if (typeof clipToRaw !== 'string' || !ctx.priorClipTargets.has(clipToRaw)) {
    failSprite(ctx.file, `${pointer}/clip_to`, 'earlier SDF layer id', clipToRaw, [
      ...ctx.priorClipTargets,
    ]);
  }
  const inset =
    insetRaw === undefined ? undefined : readNum(ctx.file, insetRaw, `${pointer}/inset`, -64, 64);
  return {
    clip_to: clipToRaw as string,
    ...(inset !== undefined ? { inset } : {}),
  };
};

const readPartLayer = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  id: string,
  pointer: string,
): SpriteLayer => {
  readRecord(
    ctx.file,
    layer,
    pointer,
    ['id', 'op', 'mask', 'material', 'at', 'shade'],
    ['scale', 'grain', 'mirror', 'pattern', 'clip_to', 'inset', 'alpha', 'feather'],
  );
  const maskName = typeof layer.mask === 'string' ? layer.mask : '';
  const mask =
    ctx.masks.get(maskName) ?? failSprite(ctx.file, `${pointer}/mask`, 'declared mask', layer.mask);
  const at = readPoint(
    ctx.file,
    layer.at,
    `${pointer}/at`,
    -ctx.width,
    ctx.width * 2,
    ctx.height * 2,
  );
  const scale =
    layer.scale === undefined
      ? undefined
      : readNum(ctx.file, layer.scale, `${pointer}/scale`, 0.1, 8);
  const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
  const feather = readFeatherOpt(ctx.file, layer.feather, `${pointer}/feather`);
  const clipRef = readClipRef(ctx, layer, pointer);
  ctx.priorClipTargets.add(id);
  return {
    id,
    op: 'part',
    mask: maskName,
    material: readMatRef(ctx, layer.material, `${pointer}/material`),
    at,
    ...(scale !== undefined ? { scale } : {}),
    shade: readShade(ctx.file, layer.shade, mask.width, mask.height, `${pointer}/shade`),
    grain: readGrain(ctx.file, layer.grain, `${pointer}/grain`),
    mirror: readMirror(ctx.file, layer.mirror, `${pointer}/mirror`),
    ...(layer.pattern !== undefined
      ? { pattern: readPattern(ctx.file, layer.pattern, ctx.materials, `${pointer}/pattern`) }
      : {}),
    ...clipRef,
    ...(alpha !== undefined ? { alpha } : {}),
    ...(feather !== undefined ? { feather } : {}),
  };
};

const readShapeOrFillLayer = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  id: string,
  op: string,
  pointer: string,
): SpriteLayer | null => {
  if (op === 'fill') {
    readRecord(ctx.file, layer, pointer, ['id', 'op', 'material', 'pattern'], ['grain', 'alpha']);
    const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
    ctx.priorClipTargets.add(id);
    return {
      id,
      op: 'fill',
      material: readMatRef(ctx, layer.material, `${pointer}/material`),
      pattern: readPattern(ctx.file, layer.pattern, ctx.materials, `${pointer}/pattern`),
      grain: readGrain(ctx.file, layer.grain, `${pointer}/grain`),
      ...(alpha !== undefined ? { alpha } : {}),
    };
  }
  if (op === 'shape') {
    readRecord(
      ctx.file,
      layer,
      pointer,
      ['id', 'op', 'shape', 'material', 'shade'],
      ['grain', 'mirror', 'pattern', 'clip', 'clip_to', 'inset', 'alpha', 'feather'],
    );
    const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
    const feather = readFeatherOpt(ctx.file, layer.feather, `${pointer}/feather`);
    const clipRef = readClipRef(ctx, layer, pointer);
    ctx.priorClipTargets.add(id);
    return {
      id,
      op: 'shape',
      shape: readShape(ctx.file, layer.shape, ctx.width, ctx.height, `${pointer}/shape`),
      material: readMatRef(ctx, layer.material, `${pointer}/material`),
      shade: readShade(ctx.file, layer.shade, ctx.width, ctx.height, `${pointer}/shade`),
      grain: readGrain(ctx.file, layer.grain, `${pointer}/grain`),
      mirror: readMirror(ctx.file, layer.mirror, `${pointer}/mirror`),
      ...(layer.pattern !== undefined
        ? { pattern: readPattern(ctx.file, layer.pattern, ctx.materials, `${pointer}/pattern`) }
        : {}),
      clip:
        layer.clip === undefined
          ? 'canvas'
          : readChoice(ctx.file, layer.clip, `${pointer}/clip`, ['canvas', 'occupied']),
      ...clipRef,
      ...(alpha !== undefined ? { alpha } : {}),
      ...(feather !== undefined ? { feather } : {}),
    };
  }
  return null;
};

const readOutlineLayer = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  id: string,
  pointer: string,
): SpriteLayer => {
  readRecord(ctx.file, layer, pointer, ['id', 'op', 'mode'], ['color', 'strength', 'inner_rim']);
  const mode = readChoice(ctx.file, layer.mode, `${pointer}/mode`, ['sel_out', 'dark', 'colored']);
  let color: string | undefined;
  if (mode === 'colored') {
    const name = typeof layer.color === 'string' ? layer.color : '';
    if (!ctx.palette.has(name)) {
      failSprite(ctx.file, `${pointer}/color`, 'palette color', layer.color);
    }
    color = name;
  } else if (layer.color !== undefined) {
    failSprite(ctx.file, `${pointer}/color`, 'omit color unless mode=colored', layer.color);
  }
  return {
    id,
    op: 'outline',
    mode,
    ...(color ? { color } : {}),
    strength:
      layer.strength === undefined
        ? 2
        : readInt(ctx.file, layer.strength, `${pointer}/strength`, 1, 3),
    inner_rim:
      layer.inner_rim === undefined
        ? false
        : readBool(ctx.file, layer.inner_rim, `${pointer}/inner_rim`),
  };
};

const readDirectLayer = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  id: string,
  op: string,
  pointer: string,
): SpriteLayer => {
  if (op === 'pattern') {
    readRecord(
      ctx.file,
      layer,
      pointer,
      ['id', 'op', 'material', 'pattern'],
      ['clip', 'clip_to', 'inset', 'alpha'],
    );
    const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
    const clipRef = readClipRef(ctx, layer, pointer);
    return {
      id,
      op: 'pattern',
      material: readMatRef(ctx, layer.material, `${pointer}/material`),
      pattern: readPattern(ctx.file, layer.pattern, ctx.materials, `${pointer}/pattern`),
      clip:
        layer.clip === undefined
          ? 'occupied'
          : readChoice(ctx.file, layer.clip, `${pointer}/clip`, ['canvas', 'occupied']),
      ...clipRef,
      ...(alpha !== undefined ? { alpha } : {}),
    };
  }
  if (op === 'outline') return readOutlineLayer(ctx, layer, id, pointer);
  readRecord(ctx.file, layer, pointer, ['id', 'op', 'shape'], ['mirror', 'clip_to', 'inset']);
  const clipRef = readClipRef(ctx, layer, pointer);
  return {
    id,
    op: 'erase',
    shape: readShape(ctx.file, layer.shape, ctx.width, ctx.height, `${pointer}/shape`),
    mirror: readMirror(ctx.file, layer.mirror, `${pointer}/mirror`),
    ...clipRef,
  };
};

const readLayer = (
  ctx: SpriteReadContext,
  raw: unknown,
  seen: Set<string>,
  pointer: string,
): SpriteLayer => {
  const layer = readRecord(ctx.file, raw, pointer);
  const id = readId(ctx.file, layer.id, `${pointer}/id`);
  if (seen.has(id)) failSprite(ctx.file, `${pointer}/id`, 'unique layer id', id);
  seen.add(id);
  const op = readChoice(ctx.file, layer.op, `${pointer}/op`, [
    'fill',
    'shape',
    'part',
    'erase',
    'outline',
    'pattern',
  ]);
  if (op === 'part') return readPartLayer(ctx, layer, id, pointer);
  return (
    readShapeOrFillLayer(ctx, layer, id, op, pointer) ??
    readDirectLayer(ctx, layer, id, op, pointer)
  );
};

/** Validates and freezes a Sprite v3 analytical SDF document directly in memory. */
export const readSpriteDocument = (raw: unknown, file = 'sprite.ashfox'): SpriteDocument => {
  const root = readRecord(file, raw, '', ['masks', 'materials', 'item']);
  const masks = readMasks(file, root.masks);
  const materials = readMaterials(file, root.materials);
  const itemRaw = readRecord(
    file,
    root.item,
    '/item',
    ['id', 'profile', 'layers'],
    ['canvas', 'palette', 'slice'],
  );
  const id = readId(file, itemRaw.id, '/item/id');
  const profile = readChoice(file, itemRaw.profile, '/item/profile', SPRITE_PROFILES);
  const [width, height] = readCanvasDims(file, itemRaw.canvas);
  const slice = readNineSlice(file, itemRaw.slice, profile, width, height);
  const palette =
    itemRaw.palette === undefined
      ? { map: new Map(), out: {} }
      : readPaletteMap(file, itemRaw.palette);
  const ctx: SpriteReadContext = {
    file,
    width,
    height,
    masks,
    materials: new Set(materials.map((m) => m.id)),
    palette: palette.map,
    priorClipTargets: new Set(),
  };
  const layerSeen = new Set<string>();
  const layers = readList(file, itemRaw.layers, '/item/layers', 96).map((layer, idx) =>
    readLayer(ctx, layer, layerSeen, `/item/layers/${idx}`),
  );
  if (layers.length === 0) failSprite(file, '/item/layers', 'at least one layer', 'empty');
  return freezeSpriteDoc({
    masks: [...masks.values()],
    materials,
    item: {
      id,
      profile,
      canvas: [width, height] as const,
      ...(slice ? { slice } : {}),
      palette: palette.out,
      layers,
    },
  });
};
