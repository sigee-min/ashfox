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
  readonly nineSlice?: SpriteNineSlice;
}
export interface SpriteAtlasClip {
  readonly sprite: string;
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
