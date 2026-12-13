/** Single authority for explicit texture allocation bounds. */
export const TEXTURE_MAX_RESOLUTION = 4_096;
export const MAX_TEXTURE_WORK = 4_000_000;

// Allow one full color pass and one full mask pass at every supported
// resolution, plus bounded overdraw. The implicit background is one fixed pass.
export const texturePaintBudget = (width: number, height: number) => {
  let remaining = 2 * width * height + MAX_TEXTURE_WORK;
  return (rect: { readonly width: number; readonly height: number }) => {
    remaining -= rect.width * rect.height;
    return remaining >= 0;
  };
};

/**
 * A preserve-mode raster may be sparse (Minecraft planes and clustered
 * high-density faces). Keep an explicit bounded detail budget instead of
 * silently truncating or downsampling the raster.
 */
export const PRESERVE_RASTER_MAX_DETAILS = 131_072;
export const PRESERVE_RASTER_MAX_TOTAL_DETAILS = 524_288;

export const isTextureDimension = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= TEXTURE_MAX_RESOLUTION;

export const assertTextureDimensions = (
  width: unknown,
  height: unknown,
  label = 'Texture',
): readonly [number, number] => {
  if (!isTextureDimension(width) || !isTextureDimension(height)) {
    throw new RangeError(
      `${label} dimensions must be safe integers from 1 to ` + `${TEXTURE_MAX_RESOLUTION}.`,
    );
  }
  return [width, height];
};

/** Preserve-mode detail budgets scale with the persisted density multiplier.
 * The scene geometry is unchanged; only the number of raster runs grows with
 * the selected canonical texture scale. */
export const preserveRasterDetailLimit = (density: number): number =>
  PRESERVE_RASTER_MAX_DETAILS * density;

export const preserveRasterTotalDetailLimit = (density: number): number =>
  PRESERVE_RASTER_MAX_TOTAL_DETAILS * density;

const BUILTIN_UINT8_ARRAY_PROTOTYPE = Uint8Array.prototype;
const TYPED_ARRAY_PROTOTYPE = Object.getPrototypeOf(BUILTIN_UINT8_ARRAY_PROTOTYPE);
const typedArrayTag = Object.getOwnPropertyDescriptor(
  TYPED_ARRAY_PROTOTYPE,
  Symbol.toStringTag,
)!.get!;
const typedArrayLength = Object.getOwnPropertyDescriptor(TYPED_ARRAY_PROTOTYPE, 'length')!.get!;

/**
 * Reads the intrinsic length of a genuine Uint8Array in constant time. Own string keys are never
 * enumerated: that costs one key per byte, and the detached snapshot drops any extra field.
 * Detached buffers report zero length, and no encoded image is empty, so zero is rejected.
 */
export const exactByteLength = (value: unknown): number | null => {
  if (
    !ArrayBuffer.isView(value) ||
    Object.getPrototypeOf(value) !== BUILTIN_UINT8_ARRAY_PROTOTYPE ||
    typedArrayTag.call(value) !== 'Uint8Array' ||
    Object.getOwnPropertySymbols(value).length !== 0
  ) {
    return null;
  }
  const length: number = typedArrayLength.call(value);
  return length === 0 ? null : length;
};
