import {
  checkSpriteBindings,
  checkSpriteLayout,
  SPRITE_STATES,
  type SpriteLayout,
} from '../../../../library/sdk/spec/spriteAtlas';
import { copySourceSpans, keySourceSpan } from '../source/spans';
import { layoutBudget, placeSpriteParts, type SpritePart, type Override } from './layout';
import {
  SPRITE_LAYOUT_ENTRIES,
  SPRITE_PROFILES,
  type Plane,
  type SpriteDocument,
} from './contract';
import {
  readDeclared,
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
  readBool,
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
function readGuides(
  file: string,
  item: Record<string, unknown>,
  [width, height]: readonly number[],
  nineSlice: SpriteDocument['item']['slice'],
) {
  const rect = (raw: unknown, ptr: string) => {
    const values = readList(file, raw, ptr, 4);
    const x = readInt(file, values[0], ptr, 0, width - 1),
      y = readInt(file, values[1], ptr, 0, height - 1);
    return {
      x,
      y,
      w: readInt(file, values[2], ptr, 1, width - x),
      h: readInt(file, values[3], ptr, 1, height - y),
    };
  };
  const hitboxes =
    item.hit === undefined ? [] : [{ kind: 'hit' as const, ...rect(item.hit, '/item/hit') }];
  if (item.layout === undefined) return { hitboxes };
  const ptr = '/item/layout';
  const r = spriteBlock(file, item.layout, ptr, schemas.layout);
  const [w, h] = readPixelSize(file, r.minimum, ptr + '/minimum', 1);
  const mode = (key: string) =>
    spriteEnum(file, r[key], ptr + '/' + key, ['stretch', 'repeat'] as const);
  const layout: SpriteLayout = {
    minimum: { width: w, height: h },
    content: rect(r.content, ptr + '/content'),
    ...('horizontal' in r ? { horizontal: mode('horizontal') } : {}),
    ...('vertical' in r ? { vertical: mode('vertical') } : {}),
  };
  try {
    checkSpriteLayout({ width, height, nineSlice, layout, hitboxes });
  } catch (e) {
    failSprite(file, ptr, 'slice and positive content and hit area at minimum', e);
  }
  return { layout, hitboxes };
}
export const readSpriteDocument = (raw: unknown, file = 'sprite.ashfox'): SpriteDocument => {
  const root = spriteBlock(file, raw, '', schemas.document);
  const budget = { remaining: SPRITE_LAYOUT_ENTRIES };
  const masks = readMasks(file, root.masks, budget);
  const materials = readMaterials(file, root.materials);
  const finishes = readFinishes(file, root.finishes ?? []);
  const item = spriteBlock(file, root.item, '/item', schemas.item);
  const id = readId(file, item.id, '/item/id');
  const profile = spriteEnum(file, item.profile, '/item/profile', SPRITE_PROFILES);
  const canvas = readCanvasDims(file, item.canvas);
  const slice = readNineSlice(file, item.slice, profile, ...canvas);
  const context = { file, canvas, masks, materials, finishes, budget };
  const roots = readParts(context, item, root.parts);
  const limits = layoutBudget();
  const { layers, anchors } = placeSpriteParts(roots, materials, new Map(), limits);
  if (!layers.length) failSprite(file, '/item/layers', 'at least one plane', 0);
  const { frames, clips } = readMotion(item, context, roots, id, limits);
  return freezeSpriteDoc({
    frames,
    clips,
    materials: [...materials.values()],
    item: {
      id,
      profile,
      canvas,
      slice,
      layers,
      anchors,
      ...readGuides(file, item, canvas, slice),
    },
  });
};

const readRepeat = (file: string, value: unknown, at: string) => {
  const r = spriteBlock(file, value, at, schemas.repeat);
  if (Object.hasOwn(r, 'step') === Object.hasOwn(r, 'radius'))
    failSprite(file, at, 'either step or radius', Object.keys(r));
  const count = readInt(file, r.count, at + '/count', 1, 16384);
  return 'step' in r
    ? { count, step: readPixelSize(file, r.step, at + '/step', -256) }
    : { count, radius: readInt(file, r.radius, at + '/radius', 0, 256) };
};

const placement = (
  context: PaintContext,
  r: Record<string, unknown>,
  at: string,
): Partial<Omit<SpritePart, 'id' | 'file'>> => {
  const { file } = context;
  const pos = (key: string) =>
    key in r ? readPixelSize(file, r[key], at + '/' + key, -256) : undefined;
  const anchors = readList(file, r.anchors ?? [], at + '/anchors', 96).map((v, i) => {
    const ptr = at + '/anchors/' + i;
    const a = spriteBlock(file, v, ptr, schemas.anchor);
    return {
      file,
      ...keySourceSpan(a, ''),
      id: readId(file, a.id, ptr + '/id'),
      at: readPixelSize(file, a.at, ptr + '/at', -256),
    };
  });
  const overrides = readOverrides(context, r.overrides, at + '/overrides');
  return {
    anchors,
    overrides,
    at: pos('at'),
    origin: pos('origin'),
    turn: 'turn' in r ? readInt(file, r.turn, at + '/turn', 0, 3) : 0,
    mirror: 'mirror' in r && spriteEnum(file, r.mirror, at + '/mirror', ['x']) === 'x',
    repeat: 'repeat' in r ? readRepeat(file, r.repeat, at + '/repeat') : undefined,
    relative: 'relative' in r ? readRelative(file, r, at) : undefined,
  };
};

const readRelative = (file: string, r: Record<string, unknown>, at: string) => {
  const match =
    typeof r.relative === 'string' &&
    /^([a-z][a-z0-9_]*(?:\[(?:0|[1-9]\d*)\])?)\.([a-z][a-z0-9_]*)$/u.exec(r.relative);
  if (!match) return failSprite(file, at + '/relative', 'sibling.anchor', r.relative);
  return { file, ...keySourceSpan(r, 'relative'), part: match[1]!, anchor: match[2]! };
};

const readOverrides = ({ file, masks }: PaintContext, raw: unknown, at: string): Override[] => {
  const seen = new Set<string>();
  return readList(file, raw ?? [], at, 96).map((value, i) => {
    const ptr = at + '/' + i;
    const r = spriteBlock(file, value, ptr, schemas.override);
    const target = r.target;
    if (typeof target !== 'string' || target.length > 1792 || seen.has(target))
      return failSprite(file, ptr + '/target', 'unique override target', target);
    seen.add(target);
    if (Object.keys(r).length === 1) failSprite(file, ptr, 'part edit', target);
    return {
      file,
      ...keySourceSpan(r, 'target'),
      target,
      ...('turn' in r && { turn: readInt(file, r.turn, ptr + '/turn', 0, 3) }),
      ...('mirror' in r && {
        mirror: spriteEnum(file, r.mirror, ptr + '/mirror', ['x', 'off']) === 'x',
      }),
      ...('mask' in r && {
        mask:
          masks.get(readId(file, r.mask, ptr + '/mask')) ??
          failSprite(file, ptr + '/mask', 'declared mask', r.mask),
      }),
      ...('move' in r && { move: readPixelSize(file, r.move, ptr + '/move', -256) }),
      ...('hide' in r && { hide: readBool(file, r.hide, ptr + '/hide') }),
      ...('material' in r && { material: readId(file, r.material, ptr + '/material') }),
    };
  });
};

interface PaintContext {
  budget: { remaining: number };
  file: string;
  canvas: ReturnType<typeof readCanvasDims>;
  materials: ReturnType<typeof readMaterials>;
  masks: ReturnType<typeof readMasks>;
  finishes: ReturnType<typeof readFinishes>;
}

const readPlane = (
  context: PaintContext,
  r: Record<string, unknown>,
  at: string,
  name: string,
  op: string,
  clip: Plane['clip'],
) => {
  const { file, canvas, masks, materials, finishes } = context;
  const [w, h] = canvas;
  const ref = (key: string) => readId(file, r[key], at + '/' + key);
  const material =
    materials.get(ref('material')) ??
    failSprite(file, at + '/material', 'declared material', r.material);
  const tone = (value: unknown, key: string) =>
    readInt(file, value, at + '/' + key, 0, material.ramp.length - 1);

  const plane: Plane = {
    id: name,
    ramp: material.id,
    ...readPaint(file, at, r, finishes, tone, material.ramp.length),
    clip,
    at: [0, 0],
    mask:
      op === 'part'
        ? (masks.get(ref('mask')) ?? failSprite(file, at + '/mask', 'declared mask', r.mask))
        : [
            op === 'shape'
              ? readCell(file, r.shape, w, h, at + '/shape', context.budget)
              : { kind: 'rect', at: [0, 0], size: canvas },
          ],
  };
  for (const op of plane.mask) if (op.tone !== undefined) tone(op.tone, 'mask');

  return copySourceSpans(r, plane);
};

const layerKind = (r: Record<string, unknown>, op: 'shape' | 'part' | 'fill') =>
  op !== 'part' ? op : 'use' in r ? 'instance' : 'layers' in r ? 'group' : 'part';

const readParts = (context: PaintContext, item: Record<string, unknown>, parts: unknown) => {
  const { file } = context;
  const definitions = readDefinitions(file, parts);
  const bound = new Map<string, SpritePart>();
  const active = new Set<string>();
  const definition = (id: string, ptr: string, depth: number): SpritePart => {
    if (active.has(id)) failSprite(file, ptr, 'acyclic part reference', id);
    const cached = bound.get(id);
    if (cached) return cached;
    const { raw, at } = definitions.get(id) ?? failSprite(file, ptr, 'declared part', id);
    active.add(id);
    const group = { id, file, ...placement(context, raw, at), children: children(raw, at, depth) };
    active.delete(id);
    bound.set(id, group);
    return group;
  };
  const children = (group: Record<string, unknown>, ptr: string, depth: number): SpritePart[] => {
    if (depth > 32) failSprite(file, ptr, 'bounded sprite layout', depth);
    const seen = new Set<string>();
    const list = readList(file, group.layers, ptr + '/layers', 96);
    if (!list.length) failSprite(file, ptr + '/layers', 'at least one plane', 0);
    return list.map((rawLayer, i) => {
      const at = ptr + '/layers/' + i;
      const r = spriteObject(file, rawLayer, at);
      const op = spriteEnum(file, r.op, at + '/op', ['part', 'shape', 'fill']);
      const kind = layerKind(r, op);
      spriteBlock(file, r, at, schemas[kind]);
      const name = readId(file, r.id, at + '/id');
      const part = { file, ...keySourceSpan(r, ''), id: name, ...placement(context, r, at) };
      if (kind === 'group') return { ...part, children: children(r, at, depth + 1) };
      if (kind === 'instance') {
        const base = definition(readId(file, r.use, at + '/use'), at + '/use', depth + 1);
        return {
          ...part,
          children: base.children,
          origin: part.origin ?? base.origin,
          anchors: [...(base.anchors ?? []), ...(part.anchors ?? [])],
          overrides: [...(part.overrides ?? []), ...(base.overrides ?? [])],
        };
      }
      const clip = readClip(file, at, r, seen);
      if (!part.repeat) seen.add(name);
      return { ...part, plane: readPlane(context, r, at, name, op, clip), fill: op === 'fill' };
    });
  };

  return children(item, '/item', 1);
};

const readDefinitions = (file: string, parts: unknown) => {
  const definitions = new Map<string, { raw: Record<string, unknown>; at: string }>();
  readList(file, parts ?? [], '/parts', 16384).forEach((v, i) => {
    const at = '/parts/' + i;
    const raw = spriteBlock(file, v, at, schemas.definition);
    const id = readId(file, raw.id, at + '/id');
    if (definitions.has(id)) failSprite(file, at, 'unique part', id);
    definitions.set(id, { raw, at });
  });

  return definitions;
};

const readMotion = (
  item: Record<string, unknown>,
  context: PaintContext,
  roots: SpritePart[],
  sprite: string,
  limits: ReturnType<typeof layoutBudget>,
) => {
  const { file, materials } = context;
  const frames: SpriteDocument['frames'][number][] = [];
  const edits = readDeclared<ReadonlyMap<string, Override>>(
    file,
    item.frames ?? [],
    '/item/frames',
    schemas.frame,
    (r, ptr, id, earlier) => {
      const parent =
        'from' in r
          ? (earlier.get(readId(file, r.from, ptr + '/from')) ??
            failSprite(file, ptr + '/from', 'earlier frame', r.from))
          : undefined;
      const changes = new Map(parent);
      for (const edit of readOverrides(context, r.overrides, ptr + '/overrides'))
        changes.set(edit.target, { ...changes.get(edit.target), ...edit });
      frames.push({ id, ...placeSpriteParts(roots, materials, changes, limits) });
      return changes;
    },
  );
  const unused = new Set(edits.keys());
  const clips = readDeclared<SpriteDocument['clips'][string]>(
    file,
    item.clips ?? [],
    '/item/clips',
    schemas.clip,
    (r, ptr) => {
      let ticks = 0;
      const steps = readList(file, r.steps, ptr + '/steps', 16384).map((step, i) => {
        const at = ptr + '/steps/' + i;
        const [name, time] = readList(file, step, at, 2);
        const frame = readId(file, name, at + '/0');
        if (!edits.has(frame)) failSprite(file, at, 'declared frame', frame);
        unused.delete(frame);
        const duration = readInt(file, time, at + '/1', 1, Number.MAX_SAFE_INTEGER - ticks);
        ticks += duration;
        return { frame, duration };
      });
      if (!steps.length) failSprite(file, ptr + '/steps', 'nonempty clip', 0);
      let last = 0;
      const events = readList(file, r.events ?? [], ptr + '/events', 16384).map((event, i) => {
        const at = ptr + '/events/' + i;
        const [tick, name] = readList(file, event, at, 2);
        last = readInt(file, tick, at + '/0', last, ticks - 1);
        return { offset: last, name: readId(file, name, at + '/1') };
      });
      const b =
        r.bind === undefined ? undefined : spriteBlock(file, r.bind, ptr + '/bind', schemas.bind);
      return {
        ...(b
          ? {
              bind: {
                state: spriteEnum(file, b.state, ptr + '/bind/state', SPRITE_STATES),
                ...('enter' in b ? { enter: readId(file, b.enter, ptr + '/bind/enter') } : {}),
              },
            }
          : {}),
        sprite,
        ticksPerSecond: readInt(
          file,
          r.ticks_per_second,
          ptr + '/ticks_per_second',
          1,
          Number.MAX_SAFE_INTEGER,
        ),
        loop: spriteEnum(file, r.loop, ptr + '/loop', ['once', 'loop'] as const),
        frames: steps,
        events,
      };
    },
  );
  for (const id of unused) failSprite(file, '/item/frames', 'frame used in a clip', id);
  const table = Object.fromEntries(clips);
  try {
    checkSpriteBindings(table);
  } catch (e) {
    failSprite(file, '/item/clips', 'unique states and declared once transitions', e);
  }
  return { frames, clips: table };
};
