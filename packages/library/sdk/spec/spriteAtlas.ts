import { wireOptional, wireRecordError, wireRequired, type WireTable } from './wire.ts';
import {
  isGameSprite,
  spriteNineSliceError,
  type SpriteNineSlice,
  type GameAssetsWire,
} from './gameManifest.ts';

export const SPRITE_ATLAS_FORMAT = 'ashfox-sprite-atlas';
export const SPRITE_ATLAS_VERSION = 1;
export const SPRITE_ATLAS_UV_ORIGIN = 'top-left';

export interface SpritePoint {
  readonly x: number;
  readonly y: number;
}
export interface SpriteRect extends SpritePoint {
  readonly w: number;
  readonly h: number;
}
/** Source pixel edges, right and down positive. Rectangles exclude the far edges.
 * Both rectangles are absent on a blank hold. Scale belongs to the owning game asset.
 */
export interface SpriteAtlasFrame {
  readonly sprite: string;
  readonly width: number;
  readonly height: number;
  readonly pivot: SpritePoint;
  readonly sockets: Readonly<Record<string, SpritePoint>>;
  readonly hitboxes: readonly (SpriteRect & { readonly kind: 'hit' | 'hurt' | 'solid' })[];
  readonly trim?: SpriteRect;
  readonly packed?: SpriteRect;
  readonly layout?: SpriteLayout;
  readonly nineSlice?: SpriteNineSlice;
}
export interface SpriteAtlasClip {
  readonly sprite: string;
  readonly bind?: { readonly state: SpriteState; readonly enter?: string };
  readonly ticksPerSecond: number;
  readonly loop: 'once' | 'loop';
  readonly frames: readonly { readonly frame: string; readonly duration: number }[];
  /** Absolute ticks from clip start. Equal offsets retain authored order. */
  readonly events: readonly { readonly name: string; readonly offset: number }[];
}
export interface SpriteAtlasWire {
  readonly format: typeof SPRITE_ATLAS_FORMAT;
  readonly version: typeof SPRITE_ATLAS_VERSION;
  readonly uvOrigin: typeof SPRITE_ATLAS_UV_ORIGIN;
  readonly image: string;
  readonly width: number;
  readonly height: number;
  readonly padding: number;
  readonly filter: 'nearest';
  readonly sprites: Readonly<Record<string, SpriteAtlasFrame>>;
  readonly clips: Readonly<Record<string, SpriteAtlasClip>>;
}
const spriteSizeWire = { width: wireRequired('count'), height: wireRequired('count') };
const spritePointWire = { x: wireRequired('finite'), y: wireRequired('finite') };
const spriteRectWire = {
  x: wireRequired('index'),
  y: wireRequired('index'),
  w: wireRequired('count'),
  h: wireRequired('count'),
};
const spriteOwnerWire = { sprite: wireRequired('text') };
function checkSpriteRecord(value: unknown, table: WireTable, label: string) {
  const error = wireRecordError(value, table, label, true);
  if (error) throw new Error('Sprite atlas: ' + error);
}
function checkSpriteRect(
  rect: SpriteRect,
  bounds: { width: number; height: number },
  label: string,
  pad = 0,
) {
  checkSpriteRecord(rect, spriteRectWire, label);
  if (
    rect.x < pad ||
    rect.y < pad ||
    rect.x + rect.w + pad > bounds.width ||
    rect.y + rect.h + pad > bounds.height
  )
    throw new Error(label + ' lies outside the atlas or source bounds');
}
function checkSpriteFrame(frame: SpriteAtlasFrame, label: string, doc: SpriteAtlasWire) {
  checkSpriteRecord(
    frame,
    {
      ...spriteOwnerWire,
      ...spriteSizeWire,
      pivot: wireRequired('record'),
      sockets: wireRequired('record'),
      hitboxes: wireRequired('list'),
      trim: wireOptional('record'),
      packed: wireOptional('record'),
      layout: wireOptional('record'),
      nineSlice: wireOptional('record'),
    },
    label,
  );
  checkSpriteRecord(frame.pivot, spritePointWire, label + '.pivot');
  for (const [name, point] of Object.entries(frame.sockets)) {
    if (!name) throw new Error(label + ' empty socket');
    checkSpriteRecord(point, spritePointWire, label + '.sockets.' + name);
  }
  for (const box of frame.hitboxes) {
    checkSpriteRecord(
      box,
      { ...spriteRectWire, kind: wireRequired('enum', ['hit', 'hurt', 'solid']) },
      label + '.hitboxes',
    );
    if (box.x + box.w > frame.width || box.y + box.h > frame.height)
      throw new Error(label + ' hitbox outside source');
  }
  checkSpriteLayout(frame);
  const { trim, packed, nineSlice } = frame;
  if (nineSlice) {
    const error = spriteNineSliceError(nineSlice, frame, label + '.nineSlice');
    if (error) throw new Error(error);
    if (trim?.w !== frame.width || trim.h !== frame.height)
      throw new Error(label + ' nine-slice must retain canvas');
  }
  if (!trim && !packed) return;
  if (!trim || !packed) throw new Error(label + ' requires paired trim and packed rectangles');
  checkSpriteRect(trim, frame, label + '.trim');
  checkSpriteRect(packed, doc, label + '.packed', doc.padding);
  if (trim.w !== packed.w || trim.h !== packed.h)
    throw new Error(label + ' rectangle size mismatch');
}
function checkSpriteAtlasClip(
  clip: SpriteAtlasClip,
  id: string,
  doc: SpriteAtlasWire,
  used: Set<string>,
) {
  checkSpriteRecord(
    clip,
    {
      ...spriteOwnerWire,
      bind: wireOptional('record'),
      ticksPerSecond: wireRequired('count'),
      loop: wireRequired('enum', ['once', 'loop']),
      frames: wireRequired('list'),
      events: wireRequired('list'),
    },
    'clips.' + id,
  );
  if (!id || !clip.frames.length) throw new Error('Empty clip or clip id');
  let ticks = 0;
  for (const step of clip.frames) {
    checkSpriteRecord(
      step,
      { frame: wireRequired('text'), duration: wireRequired('count') },
      id + '.frames',
    );
    if (!Object.hasOwn(doc.sprites, step.frame) || doc.sprites[step.frame]!.sprite !== clip.sprite)
      throw new Error(id + ' unknown or foreign frame ' + step.frame);
    used.add(step.frame);
    ticks += step.duration;
    if (!Number.isSafeInteger(ticks)) throw new Error(id + ' duration overflow');
  }
  let last = 0;
  for (const event of clip.events) {
    checkSpriteRecord(
      event,
      { name: wireRequired('text'), offset: wireRequired('index') },
      id + '.events',
    );
    if (event.offset < last || event.offset >= ticks) throw new Error(id + ' invalid event offset');
    last = event.offset;
  }
}
/** Sweep top edges. Each column remembers the first row free of earlier extrusion. */
function checkSpriteSlots(doc: SpriteAtlasWire, slots: SpriteRect[]) {
  const free = new Uint16Array(doc.width);
  const pad = doc.padding;
  let previous: SpriteRect | undefined;
  for (const rect of slots.sort((a, b) => a.y - b.y || a.x - b.x)) {
    if (
      previous &&
      rect.x === previous.x &&
      rect.y === previous.y &&
      rect.w === previous.w &&
      rect.h === previous.h
    )
      continue;
    previous = rect;
    for (let x = rect.x - pad; x < rect.x + rect.w + pad; x++) {
      if (free[x]! > rect.y - pad) throw new Error('Overlapping sprite atlas slots');
      free[x] = rect.y + rect.h + pad;
    }
  }
}
function assertSpriteAtlas(value: unknown): asserts value is SpriteAtlasWire {
  checkSpriteRecord(
    value,
    {
      format: wireRequired('const', SPRITE_ATLAS_FORMAT),
      version: wireRequired('const', SPRITE_ATLAS_VERSION),
      uvOrigin: wireRequired('const', SPRITE_ATLAS_UV_ORIGIN),
      image: wireRequired('text'),
      ...spriteSizeWire,
      padding: wireRequired('index'),
      filter: wireRequired('const', 'nearest'),
      sprites: wireRequired('record'),
      clips: wireRequired('record'),
    },
    'atlas',
  );
  const doc = value as SpriteAtlasWire;
  if (doc.width > 2048 || doc.height > 2048 || doc.padding > 16)
    throw new Error('Sprite atlas exceeds limits');
  const used = new Set<string>();
  const slots: SpriteRect[] = [];
  let pixels = 0;
  for (const [id, frame] of Object.entries(doc.sprites)) {
    checkSpriteFrame(frame, 'sprites.' + id, doc);
    if (frame.packed) slots.push(frame.packed);
    pixels += frame.width * frame.height;
    if (!id || pixels > 2048 ** 2) throw new Error('Invalid sprite id or decoded size');
  }
  checkSpriteSlots(doc, slots);
  for (const [id, clip] of Object.entries(doc.clips)) checkSpriteAtlasClip(clip, id, doc, used);
  const controls = checkSpriteBindings(doc.clips);
  checkControlGeometry(doc, controls);
  if (!pixels) throw new Error('Empty atlas');
  const animated = new Set(Object.values(doc.clips).map((c) => c.sprite));
  for (const [id, frame] of Object.entries(doc.sprites))
    if (!used.has(id) && (animated.has(frame.sprite) || id !== frame.sprite))
      throw new Error('Unreferenced or foreign frame ' + id);
}
function checkSpriteOwners(doc: SpriteAtlasWire, game: GameAssetsWire) {
  if (doc.image !== game.spriteAtlas?.image.path) throw new Error('Sprite atlas image mismatch');
  const paths = new Set([game.spriteAtlas.image.path, game.spriteAtlas.manifest.path]);
  const claimed = (file: { path: string }) => paths.has(file.path.toLowerCase());
  if (game.sharedTextures?.some(claimed) || game.assets.some((a) => a.files.some(claimed)))
    throw new Error('Conflicting sprite atlas file ownership');
  const assets = new Map(game.assets.filter(isGameSprite).map((a) => [a.id, a]));
  const owners = new Set<string>();
  for (const frame of Object.values(doc.sprites)) {
    const asset = assets.get(frame.sprite);
    if (!asset || asset.width !== frame.width || asset.height !== frame.height)
      throw new Error('Sprite atlas owner mismatch: ' + frame.sprite);
    const margins = asset.nineSlice;
    if (
      margins &&
      (['left', 'right', 'top', 'bottom'] as const).some(
        (side) => margins?.[side] !== frame.nineSlice?.[side],
      )
    )
      throw new Error('Sprite atlas margins mismatch');
    owners.add(frame.sprite);
  }
  if (owners.size !== assets.size) throw new Error('Missing sprite atlas owner');
}
export function readSpriteAtlas(value: unknown, game?: GameAssetsWire): SpriteAtlasWire {
  assertSpriteAtlas(value);
  if (game) checkSpriteOwners(value, game);
  return value;
}

export interface SpriteLayout {
  readonly minimum: { readonly width: number; readonly height: number };
  readonly content: SpriteRect;
  readonly horizontal?: 'repeat' | 'stretch';
  readonly vertical?: 'repeat' | 'stretch';
}

export const SPRITE_STATES = [
  'idle',
  'hover',
  'pressed',
  'disabled',
  'selected',
  'checked',
  'focused',
  'value',
  'activate',
  'cancel',
] as const;
export type SpriteState = (typeof SPRITE_STATES)[number];

export interface SpriteInput {
  readonly enabled: boolean;
  readonly hover: boolean;
  readonly inside?: boolean;
  readonly focused: boolean;
  readonly selected: boolean;
  readonly checked: boolean;
  readonly value: number;
}

/** Input events are edges from the host. Only the returned action is a game event. */
export function resolveSpriteInput(
  input: SpriteInput,
  captured: boolean,
  event?: 'press' | 'release' | 'activate' | 'cancel',
) {
  const { enabled, hover, inside = hover, value } = input;
  if (!Number.isFinite(value) || value < 0 || value > 1)
    throw new RangeError('Sprite value outside [0,1]');
  let action: 'activate' | 'cancel' | undefined;
  if (!enabled || event === 'cancel') {
    if (captured) action = 'cancel';
    captured = false;
  } else if (event === 'release' && captured) {
    action = inside ? 'activate' : 'cancel';
    captured = false;
  } else if (event === 'press' && inside) captured = true;
  else if (event === 'activate' && !captured) action = 'activate';
  const states: SpriteState[] = [
    !enabled ? 'disabled' : captured ? 'pressed' : hover ? 'hover' : 'idle',
  ];
  if (input.selected) states.push('selected');
  if (input.checked) states.push('checked');
  if (input.focused && enabled) states.push('focused');
  return { states, captured, action, value };
}

type SpriteGeometry = Pick<
  SpriteAtlasFrame,
  'width' | 'height' | 'nineSlice' | 'layout' | 'hitboxes'
>;
function spriteAxis(
  source: number,
  target: number,
  start: number,
  end: number,
  repeat: boolean,
  scale: number,
) {
  const span = source - start - end;
  const length = target - start - end;
  if (length < 1 || span < 1) throw new RangeError('No sprite stretch span');
  const bands = [
    [0, start, 0, start],
    [start, span, start, length],
    [source - end, end, target - end, end],
  ]
    .filter(([, size]) => size > 0)
    .map(([at, size, to, count]) => ({
      at,
      size,
      to: to * scale,
      count: count * scale,
      tile: (repeat ? size : count) * scale,
    }));
  const point = (v: number) => {
    if (v <= start) return v * scale;
    if (v >= source - end) return (target - source + v) * scale;
    // A cell anchor remains at a cell center even when the span shrinks.
    const cell = v % 1 === 0.5;
    const offset = ((v - start) * length) / span;
    return (start + (cell ? Math.floor(offset) + 0.5 : Math.round(offset))) * scale;
  };
  return { bands, point };
}

/** Target size in logical pixels. Tile from the near edge, clipping the last tile. */
export function resolveSpriteLayout(
  frame: SpriteGeometry & Pick<SpriteAtlasFrame, 'sockets' | 'pivot'>,
  width: number,
  height: number,
  scale = 1,
) {
  const { nineSlice: s, layout } = frame;
  if (
    !s ||
    ![width, height, scale, width * scale, height * scale].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    (layout && (width < layout.minimum.width || height < layout.minimum.height))
  )
    throw new RangeError('Invalid sprite layout target');
  const x = spriteAxis(frame.width, width, s.left, s.right, layout?.horizontal === 'repeat', scale);
  const y = spriteAxis(frame.height, height, s.top, s.bottom, layout?.vertical === 'repeat', scale);
  const patches = y.bands.flatMap((row) =>
    x.bands.map((col) => ({
      source: { x: col.at, y: row.at, w: col.size, h: row.size },
      target: { x: col.to, y: row.to, w: col.count, h: row.count },
      tile: { w: col.tile, h: row.tile },
    })),
  );
  const point = (p: SpritePoint) => ({ x: x.point(p.x), y: y.point(p.y) });
  const inset = (r: SpriteRect) => {
    const w = r.w + width - frame.width,
      h = r.h + height - frame.height;
    if (w < 1 || h < 1) throw new RangeError('Collapsed sprite rectangle');
    return { x: r.x * scale, y: r.y * scale, w: w * scale, h: h * scale };
  };
  const content = inset(
    layout?.content ?? {
      x: s.left,
      y: s.top,
      w: frame.width - s.left - s.right,
      h: frame.height - s.top - s.bottom,
    },
  );
  return {
    patches,
    content,
    pivot: point(frame.pivot),
    sockets: Object.fromEntries(Object.entries(frame.sockets).map(([name, p]) => [name, point(p)])),
    hitboxes: frame.hitboxes.map((box) => ({ ...inset(box), kind: box.kind })),
  };
}

export function checkSpriteLayout(frame: SpriteGeometry) {
  const { layout, nineSlice: s, width, height } = frame;
  if (!layout) return;
  const mode = wireOptional('enum', ['repeat', 'stretch']);
  checkSpriteRecord(
    layout,
    {
      minimum: wireRequired('record'),
      content: wireRequired('record'),
      horizontal: mode,
      vertical: mode,
    },
    'layout',
  );
  checkSpriteRecord(layout.minimum, spriteSizeWire, 'layout.minimum');
  checkSpriteRect(layout.content, frame, 'layout.content');
  const { width: w, height: h } = layout.minimum;
  if (
    !s ||
    w <= s.left + s.right ||
    h <= s.top + s.bottom ||
    [layout.content, ...frame.hitboxes].some((r) => w <= width - r.w || h <= height - r.h)
  )
    throw new Error('Invalid sprite layout minimum or missing slice');
}

export function checkSpriteBindings(clips: SpriteAtlasWire['clips']) {
  const seen = new Map<string, Set<SpriteState>>();
  for (const [id, clip] of Object.entries(clips)) {
    if (!clip.bind) continue;
    checkSpriteRecord(
      clip.bind,
      {
        state: wireRequired('enum', SPRITE_STATES),
        enter: wireOptional('text'),
      },
      id + '.bind',
    );
    const { state, enter } = clip.bind;
    const states = seen.get(clip.sprite) ?? new Set<SpriteState>();
    if (states.has(state)) throw new Error('Duplicate sprite binding ' + state);
    states.add(state);
    seen.set(clip.sprite, states);
    if (['activate', 'cancel', 'value'].includes(state) && (clip.loop !== 'once' || enter))
      throw new Error('Expected a single once clip for ' + state);
    if (enter) {
      const transition = Object.hasOwn(clips, enter) ? clips[enter] : undefined;
      if (
        !transition ||
        transition.sprite !== clip.sprite ||
        transition.bind ||
        transition.loop !== 'once'
      )
        throw new Error('Invalid sprite transition ' + enter);
    }
  }
  return seen;
}

function checkControlGeometry(
  doc: SpriteAtlasWire,
  controls: ReadonlyMap<string, Set<SpriteState>>,
) {
  const signatures = new Map<string, string>();
  for (const frame of Object.values(doc.sprites)) {
    const { sprite, width, height, nineSlice: s, layout } = frame;
    if (!controls.has(sprite)) continue;
    const hit = frame.hitboxes.filter((box) => box.kind === 'hit');
    if (hit.length > 1) throw new Error('Ambiguous control hit area ' + sprite);
    const box = hit[0],
      c = layout?.content;
    const signature = JSON.stringify([
      width,
      height,
      s?.left,
      s?.right,
      s?.top,
      s?.bottom,
      layout?.minimum.width,
      layout?.minimum.height,
      layout?.horizontal,
      layout?.vertical,
      c?.x,
      c?.y,
      c?.w,
      c?.h,
      box?.x,
      box?.y,
      box?.w,
      box?.h,
    ]);
    if (signatures.has(sprite) && signatures.get(sprite) !== signature)
      throw new Error('Unstable control layout ' + sprite);
    signatures.set(sprite, signature);
  }
}

/** Create once per control. Keep players keyed by state and seek value silently. */
export function spriteBindings(atlas: SpriteAtlasWire, sprite: string) {
  const bindings = new Map<SpriteState, { clip: string; enter?: string }>();
  let duration = 0;
  for (const [clip, { bind, sprite: owner, frames }] of Object.entries(atlas.clips)) {
    if (owner !== sprite || !bind) continue;
    bindings.set(bind.state, { clip, enter: bind.enter });
    if (bind.state === 'value') duration = frames.reduce((ticks, step) => ticks + step.duration, 0);
  }
  let previous: SpriteState[] = [];
  return ({ states, action, value }: ReturnType<typeof resolveSpriteInput>) => {
    const active: SpriteState[] = [...states];
    if (!bindings.has(active[0]!)) active[0] = 'idle';
    if (duration) active.splice(1, 0, 'value');
    if (action && states[0] !== 'disabled') active.push(action);
    const prior = previous;
    previous = active;
    return active.flatMap((state) => {
      const binding = bindings.get(state);
      if (!binding) return [];
      const start = state === action || !prior.includes(state);
      return [
        {
          state,
          clip: binding.clip,
          start,
          enter: start ? binding.enter : undefined,
          seek: state === 'value' ? value * duration : undefined,
        },
      ];
    });
  };
}
