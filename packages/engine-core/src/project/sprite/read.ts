import { SPRITE_PROFILES, type SpriteDocument, type SpriteLayer } from './contract';
import {
  readMasks,
  readPaintStampOrErase,
  readPatch,
  readStamps,
  type SpriteReadContext,
} from './readGrid';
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
  readMaterials,
  readMirror,
  readNineSlice,
  readPaletteMap,
  readPoint,
  readRecord,
  readShade,
  readShape,
  type RecordValue,
} from './readLayer';
import { readPattern } from './readPattern';

const readMatRef = (ctx: SpriteReadContext, val: unknown, pointer: string): string => {
  if (typeof val !== 'string' || !ctx.materials.has(val)) {
    failSprite(ctx.file, pointer, 'declared material', val);
  }
  return val as string;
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
    ['grain', 'mirror', 'pattern', 'patches', 'alpha', 'feather'],
  );
  const maskName = typeof layer.mask === 'string' ? layer.mask : '';
  const mask =
    ctx.masks.get(maskName) ?? failSprite(ctx.file, `${pointer}/mask`, 'declared mask', layer.mask);
  const mw = mask.kind === 'rows' ? mask.rows[0]!.length : mask.width;
  const mh = mask.kind === 'rows' ? mask.rows.length : mask.height;
  const at = readPoint(ctx.file, layer.at, `${pointer}/at`, 0, 63);
  if (at[0] + mw > ctx.width || at[1] + mh > ctx.height) {
    failSprite(ctx.file, pointer, 'part inside canvas', at);
  }
  const patchSeen = new Set<string>();
  const patches = readList(ctx.file, layer.patches ?? [], `${pointer}/patches`, 16).map(
    (p, idx) => {
      const parsed = readPatch(ctx, p, mask, `${pointer}/patches/${idx}`);
      if (patchSeen.has(parsed.id))
        failSprite(ctx.file, `${pointer}/patches/${idx}/id`, 'unique id', parsed.id);
      patchSeen.add(parsed.id);
      return parsed;
    },
  );
  const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
  const feather = readFeatherOpt(ctx.file, layer.feather, `${pointer}/feather`);
  return {
    id,
    op: 'part',
    mask: maskName,
    material: readMatRef(ctx, layer.material, `${pointer}/material`),
    at,
    shade: readShade(ctx.file, layer.shade, mw, mh, `${pointer}/shade`),
    grain: readGrain(ctx.file, layer.grain, `${pointer}/grain`),
    mirror: readMirror(ctx.file, layer.mirror, `${pointer}/mirror`),
    ...(layer.pattern !== undefined
      ? { pattern: readPattern(ctx.file, layer.pattern, ctx.materials, `${pointer}/pattern`) }
      : {}),
    patches,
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
      ['grain', 'mirror', 'pattern', 'clip', 'alpha', 'feather'],
    );
    const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
    const feather = readFeatherOpt(ctx.file, layer.feather, `${pointer}/feather`);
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
    if (!ctx.palette.has(name))
      failSprite(ctx.file, `${pointer}/color`, 'palette color', layer.color);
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
    readRecord(ctx.file, layer, pointer, ['id', 'op', 'material', 'pattern'], ['clip', 'alpha']);
    const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
    return {
      id,
      op: 'pattern',
      material: readMatRef(ctx, layer.material, `${pointer}/material`),
      pattern: readPattern(ctx.file, layer.pattern, ctx.materials, `${pointer}/pattern`),
      clip:
        layer.clip === undefined
          ? 'occupied'
          : readChoice(ctx.file, layer.clip, `${pointer}/clip`, ['canvas', 'occupied']),
      ...(alpha !== undefined ? { alpha } : {}),
    };
  }
  if (op === 'outline') return readOutlineLayer(ctx, layer, id, pointer);
  return readPaintStampOrErase(ctx, layer, id, op as 'paint' | 'stamp' | 'erase', pointer);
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
    'paint',
    'erase',
    'stamp',
    'outline',
    'pattern',
  ]);
  if (op === 'part') return readPartLayer(ctx, layer, id, pointer);
  return (
    readShapeOrFillLayer(ctx, layer, id, op, pointer) ??
    readDirectLayer(ctx, layer, id, op, pointer)
  );
};

/** Validates and freezes a Sprite v2 document directly in memory. */
export const readSpriteDocument = (raw: unknown, file = 'sprite.ashfox'): SpriteDocument => {
  const root = readRecord(file, raw, '', ['masks', 'materials', 'stamps', 'item']);
  const masks = readMasks(file, root.masks);
  const materials = readMaterials(file, root.materials);
  const stamps = readStamps(file, root.stamps);
  const itemRaw = readRecord(
    file,
    root.item,
    '/item',
    ['id', 'profile', 'canvas', 'palette', 'layers'],
    ['slice'],
  );
  const id = readId(file, itemRaw.id, '/item/id');
  const profile = readChoice(file, itemRaw.profile, '/item/profile', SPRITE_PROFILES);
  const [width, height] = readCanvasDims(file, itemRaw.canvas);
  const slice = readNineSlice(file, itemRaw.slice, profile, width, height);
  const palette = readPaletteMap(file, itemRaw.palette);
  const ctx: SpriteReadContext = {
    file,
    width,
    height,
    masks,
    materials: new Set(materials.map((m) => m.id)),
    stamps,
    palette: palette.map,
  };
  const layerSeen = new Set<string>();
  const layers = readList(file, itemRaw.layers, '/item/layers', 64).map((layer, idx) =>
    readLayer(ctx, layer, layerSeen, `/item/layers/${idx}`),
  );
  if (layers.length === 0) failSprite(file, '/item/layers', 'at least one layer', 'empty');
  return freezeSpriteDoc({
    masks: [...masks.values()],
    materials,
    stamps: [...stamps.values()],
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
