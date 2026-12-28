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
export function checkSpriteRect(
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
    if (event.offset < last || event.offset > ticks) throw new Error(id + ' invalid event offset');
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
  'trail',
  'loss',
  'gain',
  'warning',
] as const;
export type SpriteState = (typeof SPRITE_STATES)[number];

export interface SpriteInput {
  readonly enabled: boolean;
  /** Settle one-shots and hold loops at tick zero without changing values or actions. */
  readonly reducedMotion?: boolean;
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
  let base: SpriteState = hover ? 'hover' : 'idle';
  if (captured) base = 'pressed';
  if (!enabled) base = 'disabled';
  const states: SpriteState[] = [base];
  if (input.selected) states.push('selected');
  if (input.checked) states.push('checked');
  if (input.focused && enabled) states.push('focused');
  const cut = (event === 'cancel' || action === 'cancel') && (!enabled || !hover);
  return { states, captured, action, value, cut, reducedMotion: input.reducedMotion ?? false };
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
    if (
      ['activate', 'cancel', 'value', 'trail', 'loss', 'gain'].includes(state) &&
      (clip.loop !== 'once' || enter)
    )
      throw new Error('Expected a single once clip for ' + state);
    if (state === 'warning' && (clip.loop !== 'loop' || enter))
      throw new Error('Expected a warning loop');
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

type SpriteBinding = { clip: string; enter?: string; end: number };

function spriteStateBindings(atlas: SpriteAtlasWire, sprite: string) {
  const bindings = new Map<SpriteState, SpriteBinding>();
  for (const [clip, { bind, sprite: owner, frames, loop }] of Object.entries(atlas.clips)) {
    if (owner !== sprite || !bind) continue;
    const end = loop === 'loop' ? 0 : frames.reduce((ticks, step) => ticks + step.duration, 0);
    bindings.set(bind.state, { clip, enter: bind.enter, end });
  }
  return bindings;
}

function spriteControlLayers(
  bindings: ReadonlyMap<SpriteState, SpriteBinding>,
  { states, action, reducedMotion, cut }: ReturnType<typeof resolveSpriteInput>,
) {
  const active = [...states];
  if (!bindings.has(active[0]!)) active[0] = 'idle';
  if (bindings.has('value')) active.splice(1, 0, 'value');
  const disabled = states[0] === 'disabled';
  if (action && !disabled && !reducedMotion && !cut) active.push(action);
  return { active, disabled };
}

/** Create once per control. Keep players keyed by state and seek value silently. */
export function spriteBindings(atlas: SpriteAtlasWire, sprite: string) {
  const bindings = spriteStateBindings(atlas, sprite);
  if (!bindings.has('idle') && bindings.has('warning'))
    bindings.set('idle', bindings.get('warning')!);
  let previous: ReturnType<typeof spriteControlLayers> | undefined;
  return (input: ReturnType<typeof resolveSpriteInput>, mount = false) => {
    const { action, value, reducedMotion, cut } = input;
    const prior = mount ? undefined : previous;
    previous = spriteControlLayers(bindings, input);
    const { active, disabled } = previous;
    const enabledAgain = prior?.disabled && !disabled;
    const settle = reducedMotion || cut || !prior;
    return active.flatMap((state) => {
      const binding = bindings.get(state);
      if (!binding) return [];
      const start = state === action || !prior?.active.includes(state);
      // A directly bound idle clip can open a previously closed surface.
      const skip =
        state !== action && (settle || (enabledAgain && (state !== 'idle' || binding.enter)));
      let seek = skip ? binding.end : undefined;
      if (state === 'value') seek = value * binding.end;
      return [
        {
          state,
          clip: binding.clip,
          start,
          enter: start && !skip ? binding.enter : undefined,
          seek,
        },
      ];
    });
  };
}

function gaugeSocket(frame: SpriteAtlasFrame, role: string) {
  const matches = Object.entries(frame.sockets).filter(([key]) => key.endsWith(':' + role));
  if (matches.length > 1) throw new Error('Ambiguous gauge socket ' + role);
  return matches[0]?.[1];
}

/** Owner-local layers, plus the pack's shared motion clips. */
export function spriteGauge(atlas: SpriteAtlasWire, sprite: string) {
  const bindings = spriteStateBindings(atlas, sprite);
  function role(state: SpriteState) {
    const local = bindings.get(state);
    if (local) return local.clip;
    const matches = Object.keys(atlas.clips).filter((id) => atlas.clips[id]!.bind?.state === state);
    if (matches.length !== 1) throw new Error('Expected one gauge binding for ' + state);
    return matches[0]!;
  }
  const value = bindings.get('value'),
    trail = bindings.get('trail');
  if (!value || !trail) throw new Error('Missing gauge layers');
  const first = (id: string) => atlas.clips[id]!.frames[0]!.frame;
  const empty = first(value.clip);
  const frame = atlas.sprites[empty]!;
  const start = gaugeSocket(frame, 'start'),
    end = gaugeSocket(frame, 'end');
  if (!start || !end || start.y !== end.y) throw new Error('Missing horizontal gauge rail');
  const x = Math.floor(start.x),
    y = Math.floor(start.y);
  const w = Math.floor(end.x) - x + 1,
    h = frame.height - 2 * y;
  const loss = role('loss'),
    gain = role('gain');
  const edge = (id: string) => Math.floor(gaugeSocket(atlas.sprites[id]!, 'edge')?.x ?? 0);
  const span = edge(first(loss));
  if (x < 0 || y < 0 || w <= 0 || x + w > frame.width || h <= 0 || span <= 0)
    throw new Error('Invalid gauge rail or loss range');
  let amount: number | undefined,
    peak = 0,
    tail = 0;
  return {
    empty,
    value,
    trail: first(trail.clip),
    loss,
    gain,
    rail: { x, y, w, h },
    warning: () => role('warning'),
    update(current: number, maximum: number, reduced: boolean) {
      if (!Number.isFinite(current) || !Number.isFinite(maximum) || maximum <= 0)
        throw new RangeError('Invalid gauge reading');
      const next = Math.min(1, Math.max(0, current / maximum));
      const prior = amount;
      amount = next;
      if (reduced || prior === undefined) {
        tail = next;
        return undefined;
      }
      if (next === prior) return;
      if (next < prior) {
        peak = tail;
        return loss;
      }
      tail = next;
      return gain;
    },
    sample(pose?: string) {
      const current = amount ?? 0;
      tail =
        current + (peak - current) * (pose ? Math.min(span, Math.max(0, edge(pose))) / span : 0);
      return { live: Math.round(w * current), trail: Math.round(w * tail) };
    },
  };
}
