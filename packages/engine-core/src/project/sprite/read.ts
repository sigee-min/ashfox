import { deepFreeze } from '../../immutable';
import { declarationSchemas } from '../program/syntax/schemas';
import { declSpec, execSpec, type DeclSpec, type FieldSpec } from '../program/syntax/domainFields';
import {
  MAX_PART_SCALE,
  SPRITE_PROFILES,
  type SpriteClip,
  type SpriteClipReference,
  type SpriteDocument,
  type SpriteLayer,
  type SpriteMask,
} from './contract';
import {
  failSprite,
  readAlphaOpt,
  readBool,
  readCanvasDims,
  spriteEnum,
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
  readonly priorClipTargets: Set<string>;
}
interface LayerCtx {
  readonly ctx: SpriteReadContext;
  readonly layer: RecordValue;
  readonly id: string;
  readonly pointer: string;
}
type LF = FieldSpec<unknown, LayerCtx>;

const lp = (c: LayerCtx, k: string) => `${c.pointer}/${k}`;
const readMatRef = (ctx: SpriteReadContext, val: unknown, pointer: string): string =>
  typeof val === 'string' && ctx.materials.has(val)
    ? val
    : failSprite(ctx.file, pointer, 'declared material', val);

const readClipRef = (
  ctx: SpriteReadContext,
  layer: RecordValue,
  pointer: string,
): SpriteClipReference => {
  if (layer.clip_to === undefined) {
    if (layer.inset !== undefined) {
      failSprite(ctx.file, `${pointer}/inset`, 'omit inset unless clip_to is set', layer.inset);
    }
    return {};
  }
  if (typeof layer.clip_to !== 'string' || !ctx.priorClipTargets.has(layer.clip_to)) {
    return failSprite(ctx.file, `${pointer}/clip_to`, 'earlier SDF layer id', layer.clip_to, [
      ...ctx.priorClipTargets,
    ]);
  }
  const inset =
    layer.inset === undefined
      ? undefined
      : readNum(ctx.file, layer.inset, `${pointer}/inset`, -64, 64);
  return { clip_to: layer.clip_to, ...(inset !== undefined ? { inset } : {}) };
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
  return target.clip_to === undefined ? { clip } : target;
};

const matF: LF = { read: (v, c, k) => readMatRef(c.ctx, v, lp(c, k)) };
const patReqF: LF = { read: (v, c, k) => readPattern(c.ctx.file, v, c.ctx.materials, lp(c, k)) };
const patOptF: LF = { optional: true, read: patReqF.read };
const grainF: LF = {
  optional: true,
  default: (c: LayerCtx) => readGrain(c.ctx.file, undefined, lp(c, 'grain')),
  read: (v, c, k) => readGrain(c.ctx.file, v, lp(c, k)),
};
const mirrorF: LF = {
  optional: true,
  default: 'none',
  read: (v, c, k) => readMirror(c.ctx.file, v, lp(c, k)),
};
const alphaF: LF = { optional: true, read: (v, c, k) => readAlphaOpt(c.ctx.file, v, lp(c, k)) };
const featherF: LF = { optional: true, read: (v, c, k) => readFeatherOpt(c.ctx.file, v, lp(c, k)) };
const shapeF: LF = {
  read: (v, c, k) => readShape(c.ctx.file, v, c.ctx.width, c.ctx.height, lp(c, k)),
};

const layerSpec = (
  op: SpriteLayer['op'],
  fields: Readonly<Record<string, LF>>,
  finalize?: (o: Record<string, unknown>, c: LayerCtx) => SpriteLayer,
): DeclSpec<unknown, LayerCtx, SpriteLayer> =>
  declSpec(`sprite.${op}`, fields, { extra: { op }, finalize });

const LAYER_SPECS: Readonly<Record<SpriteLayer['op'], DeclSpec<unknown, LayerCtx, SpriteLayer>>> = {
  part: layerSpec(
    'part',
    {
      mask: {
        read: (v, c, k) => {
          const name = typeof v === 'string' ? v : '';
          if (!c.ctx.masks.has(name)) failSprite(c.ctx.file, lp(c, k), 'declared mask', v);
          return name;
        },
      },
      material: matF,
      at: {
        read: (v, c, k) =>
          readPoint(c.ctx.file, v, lp(c, k), -c.ctx.width, c.ctx.width * 2, c.ctx.height * 2),
      },
      scale: {
        optional: true,
        read: (v, c, k) => readNum(c.ctx.file, v, lp(c, k), 0.1, MAX_PART_SCALE),
      },
      grain: grainF,
      mirror: mirrorF,
      pattern: patOptF,
      alpha: alphaF,
      feather: featherF,
    },
    (o, c) => {
      const mask = c.ctx.masks.get(o.mask as string)!;
      const clipRef = readClipRef(c.ctx, c.layer, c.pointer);
      c.ctx.priorClipTargets.add(c.id);
      return {
        ...o,
        id: c.id,
        shade: readShade(c.ctx.file, c.layer.shade, mask.width, mask.height, lp(c, 'shade')),
        ...clipRef,
      } as SpriteLayer;
    },
  ),
  fill: layerSpec(
    'fill',
    { material: matF, pattern: patReqF, grain: grainF, alpha: alphaF },
    (o, c) => {
      c.ctx.priorClipTargets.add(c.id);
      return { ...o, id: c.id } as SpriteLayer;
    },
  ),
  shape: layerSpec(
    'shape',
    {
      shape: shapeF,
      material: matF,
      shade: { read: (v, c, k) => readShade(c.ctx.file, v, c.ctx.width, c.ctx.height, lp(c, k)) },
      grain: grainF,
      mirror: mirrorF,
      pattern: patOptF,
      alpha: alphaF,
      feather: featherF,
    },
    (o, c) => {
      const clip = readClip(c.ctx, c.layer, c.pointer, 'canvas');
      c.ctx.priorClipTargets.add(c.id);
      return { ...o, id: c.id, ...clip } as SpriteLayer;
    },
  ),
  outline: layerSpec(
    'outline',
    {
      mode: { read: (v, c, k) => spriteEnum(c.ctx.file, v, lp(c, k), ['sel_out', 'dark']) },
      strength: {
        optional: true,
        default: 2,
        read: (v, c, k) => readInt(c.ctx.file, v, lp(c, k), 1, 3),
      },
      inner_rim: {
        optional: true,
        default: false,
        read: (v, c, k) => readBool(c.ctx.file, v, lp(c, k)),
      },
    },
    (o, c) => ({ ...o, id: c.id }) as SpriteLayer,
  ),
  pattern: layerSpec(
    'pattern',
    { material: matF, pattern: patReqF, alpha: alphaF },
    (o, c) =>
      ({
        ...o,
        id: c.id,
        ...readClip(c.ctx, c.layer, c.pointer, 'occupied'),
      }) as SpriteLayer,
  ),
  erase: layerSpec(
    'erase',
    { shape: shapeF, mirror: mirrorF },
    (o, c) =>
      ({
        ...o,
        id: c.id,
        ...readClipRef(c.ctx, c.layer, c.pointer),
      }) as SpriteLayer,
  ),
};

const LAYER_OPS = ['fill', 'shape', 'part', 'erase', 'outline', 'pattern'] as const;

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
  const op = spriteEnum(ctx.file, layer.op, `${pointer}/op`, LAYER_OPS);
  spriteBlock(ctx.file, layer, pointer, declarationSchemas.sprite[op]);
  return execSpec(LAYER_SPECS[op], (k) => layer[k], { ctx, layer, id, pointer });
};

/** Validates and freezes a Sprite v3 analytical SDF document directly in memory. */
export const readSpriteDocument = (raw: unknown, file = 'sprite.ashfox'): SpriteDocument => {
  const root = spriteBlock(file, raw, '', declarationSchemas.sprite.document);
  const masks = readMasks(file, root.masks);
  const materials = readMaterials(file, root.materials);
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
  return deepFreeze({
    masks: [...masks.values()],
    materials,
    item: { id, profile, canvas: [width, height] as const, ...(slice ? { slice } : {}), layers },
  });
};
