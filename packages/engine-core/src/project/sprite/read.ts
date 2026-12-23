import { declarationSchemas } from '../program/syntax/schemas';
import {
  MAX_PART_SCALE,
  SPRITE_PROFILES,
  type SpriteClip,
  type SpriteClipReference,
  type SpriteDocument,
  type SpriteFinish,
  type SpriteLayer,
  type SpriteMask,
} from './contract';
import {
  failSprite,
  freezeSpriteDoc,
  readAlphaOpt,
  readBool,
  readCanvasDims,
  spriteEnum,
  readFeatherOpt,
  readFinishes,
  readGrain,
  readId,
  readInt,
  readList,
  readMasks,
  readMaterials,
  readMirror,
  readNineSlice,
  readNum,
  readPoint,
  spriteObject,
  spriteBlock,
  readShade,
  type RecordValue,
} from './readLayer';
import { checkTilePeriod, readPattern } from './readPattern';
import { readShape } from '../../textures/shape/readShape';

interface SpriteReadContext {
  readonly file: string;
  readonly width: number;
  readonly height: number;
  readonly masks: ReadonlyMap<string, SpriteMask>;
  readonly materials: ReadonlySet<string>;
  readonly finishes: ReadonlyMap<string, SpriteFinish>;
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
): SpriteClipReference => {
  const clipToRaw = layer.clip_to;
  const insetRaw = layer.inset;
  if (clipToRaw === undefined) {
    if (insetRaw !== undefined) {
      failSprite(ctx.file, `${pointer}/inset`, 'omit inset unless clip_to is set', insetRaw);
    }
    return {};
  }
  if (typeof clipToRaw !== 'string' || !ctx.priorClipTargets.has(clipToRaw)) {
    return failSprite(ctx.file, `${pointer}/clip_to`, 'earlier SDF layer id', clipToRaw, [
      ...ctx.priorClipTargets,
    ]);
  }
  const inset =
    insetRaw === undefined ? undefined : readNum(ctx.file, insetRaw, `${pointer}/inset`, -64, 64);
  return {
    clip_to: clipToRaw,
    ...(inset !== undefined ? { inset } : {}),
  };
};

const readClip = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  pointer: string,
  fallback: 'canvas' | 'occupied',
): SpriteClip => {
  const target = readClipRef(ctx, layer, pointer);
  const clip =
    layer.clip === undefined
      ? fallback
      : spriteEnum(ctx.file, layer.clip, `${pointer}/clip`, ['canvas', 'occupied']);
  // A named target takes precedence over both explicit and default clip modes.
  return target.clip_to === undefined ? { clip } : target;
};

const readPartLayer = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  id: string,
  pointer: string,
): SpriteLayer => {
  spriteBlock(ctx.file, layer, pointer, declarationSchemas.sprite.part);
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
      : readNum(ctx.file, layer.scale, `${pointer}/scale`, 0.1, MAX_PART_SCALE);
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
    shade: readShade(ctx, layer.shade, mask.width, mask.height, `${pointer}/shade`),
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
    spriteBlock(ctx.file, layer, pointer, declarationSchemas.sprite.fill);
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
    spriteBlock(ctx.file, layer, pointer, declarationSchemas.sprite.shape);
    const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
    const feather = readFeatherOpt(ctx.file, layer.feather, `${pointer}/feather`);
    const clip = readClip(ctx, layer, pointer, 'canvas');
    ctx.priorClipTargets.add(id);
    return {
      id,
      op: 'shape',
      shape: readShape(ctx.file, layer.shape, ctx.width, ctx.height, `${pointer}/shape`),
      material: readMatRef(ctx, layer.material, `${pointer}/material`),
      shade: readShade(ctx, layer.shade, ctx.width, ctx.height, `${pointer}/shade`),
      grain: readGrain(ctx.file, layer.grain, `${pointer}/grain`),
      mirror: readMirror(ctx.file, layer.mirror, `${pointer}/mirror`),
      ...(layer.pattern !== undefined
        ? { pattern: readPattern(ctx.file, layer.pattern, ctx.materials, `${pointer}/pattern`) }
        : {}),
      ...clip,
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
  spriteBlock(ctx.file, layer, pointer, declarationSchemas.sprite.outline);
  const mode = spriteEnum(ctx.file, layer.mode, `${pointer}/mode`, ['sel_out', 'dark']);
  return {
    id,
    op: 'outline',
    mode,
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
    spriteBlock(ctx.file, layer, pointer, declarationSchemas.sprite.pattern);
    const alpha = readAlphaOpt(ctx.file, layer.alpha, `${pointer}/alpha`);
    const clip = readClip(ctx, layer, pointer, 'occupied');
    return {
      id,
      op: 'pattern',
      material: readMatRef(ctx, layer.material, `${pointer}/material`),
      pattern: readPattern(ctx.file, layer.pattern, ctx.materials, `${pointer}/pattern`),
      ...clip,
      ...(alpha !== undefined ? { alpha } : {}),
    };
  }
  if (op === 'outline') return readOutlineLayer(ctx, layer, id, pointer);
  spriteBlock(ctx.file, layer, pointer, declarationSchemas.sprite.erase);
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
  const layer = spriteObject(ctx.file, raw, pointer);
  const id = readId(ctx.file, layer.id, `${pointer}/id`);
  if (seen.has(id)) failSprite(ctx.file, `${pointer}/id`, 'unique layer id', id);
  seen.add(id);
  const op = spriteEnum(ctx.file, layer.op, `${pointer}/op`, [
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
  const root = spriteBlock(file, raw, '', declarationSchemas.sprite.document);
  const masks = readMasks(file, root.masks);
  const materials = readMaterials(file, root.materials);
  const finishes = readFinishes(file, root.finishes ?? []);
  const itemRaw = spriteBlock(file, root.item, '/item', declarationSchemas.sprite.item);
  const id = readId(file, itemRaw.id, '/item/id');
  const profile = spriteEnum(file, itemRaw.profile, '/item/profile', SPRITE_PROFILES);
  const [width, height] = readCanvasDims(file, itemRaw.canvas);
  const slice = readNineSlice(file, itemRaw.slice, profile, width, height);
  const ctx: SpriteReadContext = {
    file,
    width,
    height,
    masks,
    materials: new Set(materials.map((m) => m.id)),
    finishes,
    priorClipTargets: new Set(),
  };
  const layerSeen = new Set<string>();
  const layers = readList(file, itemRaw.layers, '/item/layers', 96).map((rawLayer, idx) => {
    const pointer = `/item/layers/${idx}`;
    const layer = readLayer(ctx, rawLayer, layerSeen, pointer);
    if (profile === 'tile' && 'pattern' in layer && layer.pattern) {
      checkTilePeriod(layer.pattern, width, height, file, `${pointer}/pattern`);
    }
    return layer;
  });
  if (layers.length === 0) failSprite(file, '/item/layers', 'at least one layer', 'empty');
  return freezeSpriteDoc({
    masks: [...masks.values()],
    materials,
    finishes: [...finishes.values()],
    item: {
      id,
      profile,
      canvas: [width, height] as const,
      ...(slice ? { slice } : {}),
      layers,
    },
  });
};
