/**
 * Canonical engine-agnostic `sprites/atlas.json` (`ashfox-sprite-atlas`)
 * envelope contract (Layer 1 spec SSOT).
 *
 * The game-pack sprite atlas packer in `packages/asset-build` writes this
 * envelope and the Three.js SDK, which inlines this module verbatim, reads it
 * through `readSpriteAtlas` before any texture is loaded. Readers fail
 * closed: a missing or mismatched `format`, `version` or `uvOrigin`, an
 * unknown or malformed envelope, frame, rect or nine-slice field, a frame rect
 * outside the atlas image, or a `uv` rect that is not an ordered sub-rect of
 * [0, 1] is rejected.
 *
 * The only import is the sibling rule engine `wire.ts`, which the Three.js
 * bundle inlines ahead of this module.
 */

import {
  isWireRecord,
  wireOptional,
  wireRecordError,
  wireRequired,
  type WireTable,
} from './wire.ts';

export const SPRITE_ATLAS_FORMAT = 'ashfox-sprite-atlas';
export const SPRITE_ATLAS_VERSION = 1;
/** `uv` and `frame` are measured from the image's top-left texel (V grows downward). */
export const SPRITE_ATLAS_UV_ORIGIN = 'top-left';

/** Closed top-level key set of a sprite atlas envelope. */
const SPRITE_ATLAS_WIRE = {
  format: wireRequired('const', SPRITE_ATLAS_FORMAT),
  version: wireRequired('const', SPRITE_ATLAS_VERSION),
  uvOrigin: wireRequired('const', SPRITE_ATLAS_UV_ORIGIN),
  image: wireRequired('text'),
  width: wireRequired('count'),
  height: wireRequired('count'),
  padding: wireRequired('index'),
  sprites: wireRequired('record'),
} as const satisfies WireTable;

/** Closed key set of each `sprites[id]` frame. */
const SPRITE_ATLAS_FRAME_WIRE = {
  frame: wireRequired('record'),
  uv: wireRequired('list'),
  nineSlice: wireOptional('record'),
} as const satisfies WireTable;

/** Closed key set of each frame's texel rect. */
const SPRITE_ATLAS_RECT_WIRE = {
  x: wireRequired('index'),
  y: wireRequired('index'),
  w: wireRequired('count'),
  h: wireRequired('count'),
} as const satisfies WireTable;

/** Closed key set of a frame's 9-slice margins in texels. */
const SPRITE_ATLAS_NINE_SLICE_WIRE = {
  left: wireRequired('index'),
  right: wireRequired('index'),
  top: wireRequired('index'),
  bottom: wireRequired('index'),
} as const satisfies WireTable;

interface SpriteAtlasNineSlice {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface SpriteAtlasFrame {
  readonly frame: { readonly x: number; readonly y: number; readonly w: number; readonly h: number };
  /** `[u0, v0, u1, v1]` in top-left-origin UV space. */
  readonly uv: readonly [number, number, number, number];
  readonly nineSlice?: SpriteAtlasNineSlice;
}

/** Fields every reader may rely on after `readSpriteAtlas`. */
export interface SpriteAtlasWire {
  readonly format: typeof SPRITE_ATLAS_FORMAT;
  readonly version: typeof SPRITE_ATLAS_VERSION;
  readonly uvOrigin: typeof SPRITE_ATLAS_UV_ORIGIN;
  readonly image: string;
  readonly width: number;
  readonly height: number;
  readonly padding: number;
  readonly sprites: Readonly<Record<string, SpriteAtlasFrame>>;
}

const isUnitRect = (uv: readonly unknown[]): boolean =>
  uv.length === 4 &&
  uv.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1) &&
  Number(uv[0]) < Number(uv[2]) &&
  Number(uv[1]) < Number(uv[3]);

const rectFits = (rect: Readonly<Record<string, unknown>>, width: number, height: number) =>
  Number(rect.x) + Number(rect.w) <= width && Number(rect.y) + Number(rect.h) <= height;

const spriteFrameError = (
  value: unknown,
  label: string,
  width: number,
  height: number,
): string | null => {
  const error = wireRecordError(value, SPRITE_ATLAS_FRAME_WIRE, label, true);
  if (error !== null || !isWireRecord(value)) return error;
  const rect = value.frame;
  const rectError = wireRecordError(rect, SPRITE_ATLAS_RECT_WIRE, `${label}.frame`, true);
  if (rectError !== null || !isWireRecord(rect)) return rectError;
  if (!rectFits(rect, width, height)) return `${label}.frame lies outside the atlas image`;
  if (!Array.isArray(value.uv) || !isUnitRect(value.uv))
    return `${label}.uv must be an ordered [u0, v0, u1, v1] rect within [0, 1]`;
  if (!Object.hasOwn(value, 'nineSlice')) return null;
  return wireRecordError(value.nineSlice, SPRITE_ATLAS_NINE_SLICE_WIRE, `${label}.nineSlice`, true);
};

const spriteAtlasError = (value: unknown): string | null => {
  const error = wireRecordError(value, SPRITE_ATLAS_WIRE, 'atlas', true);
  if (error !== null || !isWireRecord(value) || !isWireRecord(value.sprites)) return error;
  const width = Number(value.width);
  const height = Number(value.height);
  for (const [id, frame] of Object.entries(value.sprites)) {
    const frameError = spriteFrameError(frame, `sprites.${id}`, width, height);
    if (frameError !== null) return frameError;
  }
  return null;
};

function assertSpriteAtlas(value: unknown): asserts value is SpriteAtlasWire {
  const error = spriteAtlasError(value);
  if (error !== null) throw new Error(`Sprite atlas: ${error}`);
}

/** Validates a parsed sprite atlas envelope against the canonical wire schema, throwing on any violation. */
export const readSpriteAtlas = (value: unknown): SpriteAtlasWire => {
  assertSpriteAtlas(value);
  return value;
};
