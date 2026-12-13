import type { ProjectDocument, TextureAsset } from '../../model';
import type { TextureRaster } from '../../model/texture';
import type { TextureComposition } from './types';
import { parseSurfaceColor, type RgbColor } from '../color';
import {
  assertTextureDimensions,
  texturePaintBudget,
  PRESERVE_RASTER_MAX_DETAILS,
  PRESERVE_RASTER_MAX_TOTAL_DETAILS,
} from '../limits';
import { composeTextureRaster } from './composition';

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
  const r = color.r;
  const g = color.g;
  const b = color.b;
  const endY = y + fillHeight;
  for (let targetY = y; targetY < endY; targetY += 1) {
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

const isAllowedAlpha = (alpha: number, soft: boolean): boolean =>
  soft ? Number.isSafeInteger(alpha) && alpha >= 0 && alpha <= 255 : alpha === 0 || alpha === 255;

const assertCanvasDetail = (
  detail: TextureComposition['canvasDetails'][number],
  index: number,
  width: number,
  height: number,
  soft: boolean,
): RgbColor => {
  if (detail === null || typeof detail !== 'object') {
    throw new TypeError(`Texture raster detail ${index} must be an object.`);
  }
  const color = parseSurfaceColor(detail.color);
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
  return color;
};

const isBinaryBits = (bits: string): boolean => {
  if (bits.length === 0) return false;
  for (let i = 0; i < bits.length; i += 1) {
    const code = bits.charCodeAt(i);
    if (code !== 48 && code !== 49) return false;
  }
  return true;
};

const assertAlphaMask = (
  mask: TextureComposition['alphaMasks'][number],
  index: number,
  width: number,
  height: number,
): void => {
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
};

interface ParsedTextureComposition {
  readonly background: RgbColor;
  readonly detailColors: readonly RgbColor[];
}

const assertTextureComposition = (
  width: number,
  height: number,
  composition: TextureComposition,
): ParsedTextureComposition => {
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
  if (!Array.isArray(composition.canvasDetails) || !Array.isArray(composition.alphaMasks)) {
    throw new TypeError('Texture composition details and masks must be arrays.');
  }
  if (
    composition.canvasDetails.length > PRESERVE_RASTER_MAX_DETAILS ||
    composition.alphaMasks.length > PRESERVE_RASTER_MAX_DETAILS ||
    composition.canvasDetails.length + composition.alphaMasks.length >
      PRESERVE_RASTER_MAX_TOTAL_DETAILS
  ) {
    throw new RangeError('Texture raster details exceed the bounded asset budget.');
  }
  return validatePaint(width, height, composition, soft, background);
};
const validatePaint = (
  width: number,
  height: number,
  composition: TextureComposition,
  soft: boolean,
  background: RgbColor,
) => {
  const admits = texturePaintBudget(width, height);
  const detailColors: RgbColor[] = [];
  for (const [index, detail] of composition.canvasDetails.entries()) {
    detailColors.push(assertCanvasDetail(detail, index, width, height, soft));
    if (!admits(detail)) throw new RangeError('Texture raster exceeds the paint work budget.');
  }
  for (const [index, mask] of composition.alphaMasks.entries()) {
    if (mask && !admits(mask))
      throw new RangeError('Texture raster exceeds the paint work budget.');
    assertAlphaMask(mask, index, width, height);
  }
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
  const bytes = rgba;
  const view: CanonicalRgbaBytes = {
    get length(): number {
      return bytes.length;
    },
    at(index: number): number | undefined {
      return Number.isSafeInteger(index) && index >= 0 && index < bytes.length
        ? bytes[index]
        : undefined;
    },
    copy(): Uint8Array {
      return new Uint8Array(bytes);
    },
    *[Symbol.iterator](): Iterator<number> {
      for (let index = 0; index < bytes.length; index += 1) {
        yield bytes[index]!;
      }
    },
  };
  Object.freeze(view);
  canonicalByteBuffers.set(view, bytes);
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
  if (
    bytes === undefined ||
    bytes === null ||
    typeof bytes !== 'object' ||
    !Object.isFrozen(bytes) ||
    !Number.isSafeInteger(bytes.length) ||
    bytes.length !== expectedLength ||
    typeof bytes.at !== 'function' ||
    typeof bytes.copy !== 'function' ||
    typeof bytes[Symbol.iterator] !== 'function'
  ) {
    throw new RangeError('Canonical texture RGBA bytes must contain exactly four bytes per texel.');
  }
  // These exact views own private Uint8Array storage and expose copies only.
  // Their constructor already guarantees immutable dense bytes; foreign views
  // must still pass the full scan even when they are frozen.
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
      throw new RangeError(
        'Canonical texture RGBA bytes must contain exactly four bytes per texel.',
      );
    }
    index += 1;
  }
  if (index !== expectedLength) {
    throw new RangeError('Canonical texture RGBA bytes must contain exactly four bytes per texel.');
  }
};

const applyAlphaMasks = (
  rgba: Uint8Array,
  width: number,
  masks: readonly TextureComposition['alphaMasks'][number][],
): void => {
  for (let m = 0; m < masks.length; m += 1) {
    const mask = masks[m]!;
    const mw = mask.width;
    const mh = mask.height;
    const mx = mask.x;
    const my = mask.y;
    const bits = mask.bits;
    for (let row = 0; row < mh; row += 1) {
      let alphaOffset = ((my + row) * width + mx) * 4 + 3;
      const bitStart = row * mw;
      for (let column = 0; column < mw; column += 1) {
        // Alpha is intentionally the final raster operation. Color paint
        // cannot overwrite a source-owned coverage decision.
        rgba[alphaOffset] = bits.charCodeAt(bitStart + column) === 49 ? 255 : 0;
        alphaOffset += 4;
      }
    }
  }
};

interface CachedRasterEntry {
  readonly width: number;
  readonly height: number;
  readonly raster: CanonicalTextureRaster;
}

const textureRasterCache = new WeakMap<TextureRaster, CachedRasterEntry>();

const allFrozen = (items: readonly object[]): boolean =>
  items.every((item) => Object.isFrozen(item));

const isFrozenTextureRaster = (raster: TextureRaster): boolean =>
  Object.isFrozen(raster) &&
  Object.isFrozen(raster.canvasDetails) &&
  allFrozen(raster.canvasDetails) &&
  (raster.alphaMasks === undefined ||
    (Object.isFrozen(raster.alphaMasks) && allFrozen(raster.alphaMasks)));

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
  applyAlphaMasks(rgba, width, composition.alphaMasks);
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
  });
  if (isFrozenTextureRaster(spec)) {
    textureRasterCache.set(spec, { width, height, raster });
  }
  return raster;
};

export const rasterizeTexture = (
  document: ProjectDocument,
  texture: TextureAsset,
): CanonicalTextureRaster => {
  assertTextureDimensions(texture.width, texture.height, 'Canonical texture');
  if (texture.raster !== undefined) {
    const cached = textureRasterCache.get(texture.raster);
    if (
      cached !== undefined &&
      cached.width === texture.width &&
      cached.height === texture.height
    ) {
      return cached.raster;
    }
  }
  const composition = composeTextureRaster(document, texture);
  const raster = rasterizeCanonicalTexture(texture.width, texture.height, composition);
  if (texture.raster !== undefined && isFrozenTextureRaster(texture.raster)) {
    textureRasterCache.set(texture.raster, {
      width: texture.width,
      height: texture.height,
      raster,
    });
  }
  return raster;
};
