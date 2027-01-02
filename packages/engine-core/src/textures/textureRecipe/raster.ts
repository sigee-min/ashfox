import type {
  ProjectDocument,
  TextureAlphaMask,
  TextureAsset,
  TextureCanvasDetail,
} from '../../model';
import type { TextureRaster, TextureUsedArea } from '../../model/texture';
import { fillUnused } from '../procedural/cutout';
import { parseSurfaceColor, type RgbColor } from '../color';
import {
  assertTextureDimensions,
  texturePaintBudget,
  PRESERVE_RASTER_MAX_DETAILS,
  PRESERVE_RASTER_MAX_TOTAL_DETAILS,
} from '../limits';

/** Deterministic composition of one source-owned explicit raster. */
interface TextureComposition {
  background: string;
  backgroundAlpha: number;
  alphaMode?: 'binary' | 'soft';
  canvasDetails: readonly TextureCanvasDetail[];
  alphaMasks: readonly TextureAlphaMask[];
  used?: readonly TextureUsedArea[];
}

/**
 * Read-only canonical RGBA bytes.
 *
 * The backing byte buffer is kept in a closure. Consumers can inspect a byte,
 * iterate the bytes, or explicitly request a mutable copy at an I/O boundary,
 * but cannot obtain a typed-array view or mutate raster authority in place.
 */
export interface CanonicalRgbaBytes extends Iterable<number> {
  readonly length: number;
  at(index: number): number | undefined;
  copy(): Uint8Array;
}

export interface CanonicalTextureRaster {
  readonly width: number;
  readonly height: number;
  readonly rgba: CanonicalRgbaBytes;
}

const isAllowedAlpha = (alpha: number, soft: boolean): boolean =>
  soft ? Number.isSafeInteger(alpha) && alpha >= 0 && alpha <= 255 : alpha === 0 || alpha === 255;

const fill = (
  rgba: Uint8Array,
  width: number,
  x: number,
  y: number,
  fillWidth: number,
  fillHeight: number,
  color: RgbColor,
  alpha: number,
): void => {
  const { r, g, b } = color;
  for (let targetY = y; targetY < y + fillHeight; targetY += 1) {
    let offset = (targetY * width + x) * 4;
    const endOffset = offset + fillWidth * 4;
    while (offset < endOffset) {
      rgba[offset] = r;
      rgba[offset + 1] = g;
      rgba[offset + 2] = b;
      rgba[offset + 3] = alpha;
      offset += 4;
    }
  }
};

const assertTextureRect = (
  x: unknown,
  y: unknown,
  width: unknown,
  height: unknown,
  textureWidth: number,
  textureHeight: number,
  label: string,
): void => {
  if (
    !Number.isSafeInteger(x) ||
    !Number.isSafeInteger(y) ||
    !Number.isSafeInteger(width) ||
    !Number.isSafeInteger(height) ||
    (x as number) < 0 ||
    (y as number) < 0 ||
    (width as number) <= 0 ||
    (height as number) <= 0 ||
    (x as number) + (width as number) > textureWidth ||
    (y as number) + (height as number) > textureHeight
  ) {
    throw new RangeError(`${label} must be a positive integer rectangle inside the texture atlas.`);
  }
};

const isBinaryBits = (bits: string): boolean => {
  if (bits.length === 0) return false;
  for (let i = 0; i < bits.length; i += 1) {
    const code = bits.charCodeAt(i);
    if (code !== 48 && code !== 49) return false;
  }
  return true;
};

const assertUsedAreas = (
  width: number,
  height: number,
  areas: readonly TextureUsedArea[] = [],
): void => {
  for (const [index, { x, y, width: w, height: h, bits }] of areas.entries()) {
    assertTextureRect(x, y, w, h, width, height, `Texture used area ${index}`);
    if (bits !== undefined && (bits.length !== w * h || !isBinaryBits(bits)))
      throw new RangeError(`Texture used area ${index} must exactly fill its binary rectangle.`);
  }
};

const assertTextureComposition = (
  width: number,
  height: number,
  composition: TextureComposition,
): { readonly background: RgbColor; readonly detailColors: readonly RgbColor[] } => {
  if (composition === null || typeof composition !== 'object') {
    throw new TypeError('Texture composition must be an object.');
  }
  const soft = composition.alphaMode === 'soft';
  const background = parseSurfaceColor(composition.background);
  if (!isAllowedAlpha(composition.backgroundAlpha, soft)) {
    throw new RangeError(
      soft
        ? 'Texture background soft alpha must be an integer 0..255.'
        : 'Texture background alpha must be exactly 0 or 255.',
    );
  }
  const { canvasDetails, alphaMasks } = composition;
  if (!Array.isArray(canvasDetails) || !Array.isArray(alphaMasks)) {
    throw new TypeError('Texture composition details and masks must be arrays.');
  }
  if (
    canvasDetails.length > PRESERVE_RASTER_MAX_DETAILS ||
    alphaMasks.length > PRESERVE_RASTER_MAX_DETAILS ||
    canvasDetails.length + alphaMasks.length > PRESERVE_RASTER_MAX_TOTAL_DETAILS
  ) {
    throw new RangeError('Texture raster details exceed the bounded asset budget.');
  }
  const admits = texturePaintBudget(width, height);
  const detailColors: RgbColor[] = [];
  for (const [index, detail] of canvasDetails.entries()) {
    if (detail === null || typeof detail !== 'object') {
      throw new TypeError(`Texture raster detail ${index} must be an object.`);
    }
    detailColors.push(parseSurfaceColor(detail.color));
    if (!isAllowedAlpha(detail.alpha, soft)) {
      throw new RangeError(
        soft
          ? `Texture raster detail ${index} soft alpha must be an integer 0..255.`
          : `Texture raster detail ${index} alpha must be 0 or 255.`,
      );
    }
    assertTextureRect(
      detail.x,
      detail.y,
      detail.width,
      detail.height,
      width,
      height,
      `Texture raster detail ${index}`,
    );
    if (!admits(detail)) throw new RangeError('Texture raster exceeds the paint work budget.');
  }
  for (const [index, mask] of alphaMasks.entries()) {
    if (mask && !admits(mask)) {
      throw new RangeError('Texture raster exceeds the paint work budget.');
    }
    if (mask === null || typeof mask !== 'object') {
      throw new TypeError(`Texture alpha mask ${index} must be an object.`);
    }
    assertTextureRect(
      mask.x,
      mask.y,
      mask.width,
      mask.height,
      width,
      height,
      `Texture alpha mask ${index}`,
    );
    if (
      typeof mask.bits !== 'string' ||
      mask.bits.length !== mask.width * mask.height ||
      !isBinaryBits(mask.bits)
    ) {
      throw new RangeError(`Texture alpha mask ${index} must exactly fill its binary rectangle.`);
    }
  }
  assertUsedAreas(width, height, composition.used);
  return { background, detailColors };
};

const canonicalByteBuffers = new WeakMap<CanonicalRgbaBytes, Uint8Array>();

export const isCanonicalByteView = (bytes: CanonicalRgbaBytes): boolean =>
  canonicalByteBuffers.has(bytes);

export const canonicalRgbaBackingBuffer = (bytes: CanonicalRgbaBytes): Uint8Array | undefined =>
  canonicalByteBuffers.get(bytes);

export const sealCanonicalRgba = (rgba: Uint8Array): CanonicalRgbaBytes => {
  // The caller transfers this freshly allocated buffer and never retains it.
  // Keeping it in the closure avoids a second full-size allocation at peak.
  const view: CanonicalRgbaBytes = {
    get length(): number {
      return rgba.length;
    },
    at(index: number): number | undefined {
      return Number.isSafeInteger(index) && index >= 0 && index < rgba.length
        ? rgba[index]
        : undefined;
    },
    copy(): Uint8Array {
      return new Uint8Array(rgba);
    },
    *[Symbol.iterator](): Iterator<number> {
      for (let index = 0; index < rgba.length; index += 1) yield rgba[index]!;
    },
  };
  Object.freeze(view);
  canonicalByteBuffers.set(view, rgba);
  return view;
};

export const assertCanonicalTextureRaster = (value: unknown): void => {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('Canonical texture raster must be an object.');
  }
  const raster = value as Partial<CanonicalTextureRaster>;
  const [width, height] = assertTextureDimensions(raster.width, raster.height, 'Canonical texture');
  const expectedLength = width * height * 4;
  const bytes = raster.rgba;
  const msg = 'Canonical texture RGBA bytes must contain exactly four bytes per texel.';
  if (
    !bytes ||
    typeof bytes !== 'object' ||
    !Object.isFrozen(bytes) ||
    !Number.isSafeInteger(bytes.length) ||
    bytes.length !== expectedLength ||
    typeof bytes.at !== 'function' ||
    typeof bytes.copy !== 'function' ||
    typeof bytes[Symbol.iterator] !== 'function'
  ) {
    throw new RangeError(msg);
  }
  // Exact views own private Uint8Array storage and expose copies only; foreign
  // views must still pass the full scan even when frozen.
  if (canonicalByteBuffers.has(bytes)) return;
  let index = 0;
  for (const byte of bytes) {
    if (
      index >= expectedLength ||
      !Number.isInteger(byte) ||
      byte < 0 ||
      byte > 255 ||
      bytes.at(index) !== byte
    ) {
      throw new RangeError(msg);
    }
    index += 1;
  }
  if (index !== expectedLength) throw new RangeError(msg);
};

const textureRasterCache = new WeakMap<
  TextureRaster,
  { readonly width: number; readonly height: number; readonly raster: CanonicalTextureRaster }
>();

const isFrozenTextureRaster = (raster: TextureRaster): boolean =>
  Object.isFrozen(raster) &&
  Object.isFrozen(raster.canvasDetails) &&
  raster.canvasDetails.every((item) => Object.isFrozen(item)) &&
  (raster.alphaMasks === undefined ||
    (Object.isFrozen(raster.alphaMasks) &&
      raster.alphaMasks.every((item) => Object.isFrozen(item))));

export const createCanonicalTextureRaster = (
  width: number,
  height: number,
  rgba: ArrayLike<number>,
): CanonicalTextureRaster =>
  Object.freeze({ width, height, rgba: sealCanonicalRgba(new Uint8Array(rgba)) });

/** Materialize a validated explicit composition without a ProjectDocument. */
export const rasterizeCanonicalTexture = (
  width: number,
  height: number,
  composition: TextureComposition,
): CanonicalTextureRaster => {
  assertTextureDimensions(width, height, 'Canonical texture');
  const parsed = assertTextureComposition(width, height, composition);
  const rgba = new Uint8Array(width * height * 4);
  fill(rgba, width, 0, 0, width, height, parsed.background, composition.backgroundAlpha);
  for (let index = 0; index < composition.canvasDetails.length; index += 1) {
    const detail = composition.canvasDetails[index]!;
    fill(
      rgba,
      width,
      detail.x,
      detail.y,
      detail.width,
      detail.height,
      parsed.detailColors[index]!,
      detail.alpha,
    );
  }
  if (composition.used) fillUnused(rgba, width, height, composition.used, 3);
  // Alpha is intentionally the final raster operation. Color paint cannot
  // overwrite a source-owned coverage decision.
  for (const mask of composition.alphaMasks) {
    const { width: mw, height: mh, x: mx, y: my, bits } = mask;
    for (let row = 0; row < mh; row += 1) {
      let alphaOffset = ((my + row) * width + mx) * 4 + 3;
      const bitStart = row * mw;
      for (let col = 0; col < mw; col += 1) {
        rgba[alphaOffset] = bits.charCodeAt(bitStart + col) === 49 ? 255 : 0;
        alphaOffset += 4;
      }
    }
  }
  return Object.freeze({ width, height, rgba: sealCanonicalRgba(rgba) });
};

/** Materialize a TextureRaster with WeakMap caching when the descriptor is deeply frozen. */
export const rasterizeTextureSpec = (
  width: number,
  height: number,
  spec: TextureRaster,
): CanonicalTextureRaster => {
  assertTextureDimensions(width, height, 'Canonical texture');
  const cached = textureRasterCache.get(spec);
  if (cached !== undefined && cached.width === width && cached.height === height) {
    return cached.raster;
  }
  const raster = rasterizeCanonicalTexture(width, height, {
    background: spec.background,
    backgroundAlpha: spec.backgroundAlpha,
    ...(spec.alphaMode !== undefined ? { alphaMode: spec.alphaMode } : {}),
    canvasDetails: spec.canvasDetails,
    alphaMasks: spec.alphaMasks ?? [],
    used: spec.used,
  });
  if (isFrozenTextureRaster(spec)) {
    textureRasterCache.set(spec, { width, height, raster });
  }
  return raster;
};

export const rasterizeTexture = (
  _document: ProjectDocument,
  texture: TextureAsset,
): CanonicalTextureRaster => {
  assertTextureDimensions(texture.width, texture.height, 'Canonical texture');
  const raster = texture.raster;
  const soft = raster?.alphaMode === 'soft';
  if (
    raster === undefined ||
    !isAllowedAlpha(raster.backgroundAlpha, soft) ||
    raster.canvasDetails.some((detail) => !isAllowedAlpha(detail.alpha, soft))
  ) {
    throw new TypeError('Texture raster alpha must be explicit.');
  }
  return rasterizeTextureSpec(texture.width, texture.height, raster);
};
