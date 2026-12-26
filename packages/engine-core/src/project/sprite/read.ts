import { SPRITE_PROFILES, type Plane, type SpriteDocument } from './contract';
import {
  readMasks,
  readMaterials,
  readFinishes,
  readCanvasDims,
  readNineSlice,
  readCell,
  readPixelSize,
  freezeSpriteDoc,
} from './readLayer';
import { spriteSchemas as schemas } from './schema';
import {
  failSprite,
  readId,
  readInt,
  readList,
  spriteEnum,
  spriteBlock,
  spriteObject,
} from './readHelp';

const readClip = (
  file: string,
  at: string,
  r: Record<string, unknown>,
  seen: ReadonlySet<string>,
) => {
  const target = r.clip_to === undefined ? undefined : readId(file, r.clip_to, at + '/clip_to');
  if (target && !seen.has(target)) failSprite(file, at + '/clip_to', 'earlier plane', target);
  if (!target && r.inset !== undefined)
    failSprite(file, at + '/inset', 'clip_to for inset', r.inset);
  return target ? { target, inset: readInt(file, r.inset ?? 0, at + '/inset', 0, 256) } : undefined;
};
const readPaint = (
  file: string,
  at: string,
  r: Record<string, unknown>,
  finishes: ReturnType<typeof readFinishes>,
  tone: (v: unknown, k: string) => number,
  count: number,
): Pick<Plane, 'top' | 'shadow' | 'stop' | 'dither' | 'intent' | 'outline'> => {
  const finish =
    r.finish === undefined
      ? undefined
      : (finishes.get(readId(file, r.finish, at + '/finish')) ??
        failSprite(file, at + '/finish', 'declared finish', r.finish));
  const top = r.top ?? finish?.top,
    shadow = r.shadow ?? finish?.shadow;
  const stop = tone(r.tone, 'tone');
  const dither =
    r.dither === undefined ? undefined : readInt(file, r.dither, at + '/dither', 1, 15);
  if (dither && stop + 1 >= count)
    failSprite(file, at + '/tone', 'stop with a brighter neighbor', stop);
  return {
    stop,
    dither,
    top: top === undefined ? undefined : tone(top, 'top'),
    shadow: shadow === undefined ? undefined : tone(shadow, 'shadow'),
    outline:
      r.outline === 'off' || r.outline === 'sel_out' ? r.outline : tone(r.outline ?? 0, 'outline'),
    intent:
      r.intent === undefined
        ? undefined
        : spriteEnum(file, r.intent, at + '/intent', ['glyph', 'highlight'] as const),
  };
};
export const readSpriteDocument = (raw: unknown, file = 'sprite.ashfox'): SpriteDocument => {
  const root = spriteBlock(file, raw, '', schemas.document);
  const masks = readMasks(file, root.masks);
  const materials = readMaterials(file, root.materials);
  const finishes = readFinishes(file, root.finishes ?? []);
  const item = spriteBlock(file, root.item, '/item', schemas.item);
  const id = readId(file, item.id, '/item/id');
  const profile = spriteEnum(file, item.profile, '/item/profile', SPRITE_PROFILES);
  const canvas = readCanvasDims(file, item.canvas);
  const [w, h] = canvas;
  const slice = readNineSlice(file, item.slice, profile, w, h);
  const seen = new Set<string>();
  const layers = readList(file, item.layers, '/item/layers', 96).map((rawLayer, i): Plane => {
    const at = '/item/layers/' + i;
    const r = spriteObject(file, rawLayer, at);
    const op = spriteEnum(file, r.op, at + '/op', ['part', 'shape', 'fill']);
    spriteBlock(file, r, at, schemas[op]);
    const name = readId(file, r.id, at + '/id');
    if (seen.has(name)) failSprite(file, at + '/id', 'unique plane', name);
    const ref = (key: string) => readId(file, r[key], at + '/' + key);
    const material =
      materials.get(ref('material')) ??
      failSprite(file, at + '/material', 'declared material', r.material);
    const tone = (value: unknown, key: string) =>
      readInt(file, value, at + '/' + key, 0, material.ramp.length - 1);
    const clip = readClip(file, at, r, seen);
    seen.add(name);
    const plane: Plane = {
      id: name,
      ramp: material.id,
      ...readPaint(file, at, r, finishes, tone, material.ramp.length),
      clip,
      at: op === 'part' ? readPixelSize(file, r.at, at + '/at', -256) : [0, 0],
      mask:
        op === 'part'
          ? (masks.get(ref('mask')) ?? failSprite(file, at + '/mask', 'declared mask', r.mask))
          : [
              op === 'shape'
                ? readCell(file, r.shape, w, h, at + '/shape')
                : { kind: 'rect', at: [0, 0], size: canvas },
            ],
    };
    for (const op of plane.mask) if (op.tone !== undefined) tone(op.tone, 'mask');
    return plane;
  });
  if (!layers.length) failSprite(file, '/item/layers', 'at least one plane', 0);
  return freezeSpriteDoc({
    materials: [...materials.values()],
    item: { id, profile, canvas, slice, layers },
  });
};
