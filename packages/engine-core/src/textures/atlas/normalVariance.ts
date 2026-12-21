import { clamp01, clampByte } from '@ashfox/internal-contracts';
import { SRGB_BYTE_TO_LINEAR, linearChannelToSrgb } from '../colorSpace';

/**
 * Complete mip level buffers produced by normal-variance baking.
 * Channels preserve Ashfox's canonical layout:
 * - `baseColor`: RGBA8 sRGB color + cutout coverage alpha (filtered in linear light).
 * - `orm`: RGBA8 linear `[ao, perceptualRoughness, metallic, height]`.
 * - `normal`: RGBA8 OpenGL/glTF tangent-space normal (`clampByte(n * 127 + 128)`) + alpha/basin.
 */
export interface NormalVarianceMipLevel {
  readonly level: number;
  readonly width: number;
  readonly height: number;
  readonly normal: Uint8Array;
  readonly orm: Uint8Array;
  readonly baseColor?: Uint8Array;
}

export interface NormalVarianceLayerChain {
  readonly layer: number;
  readonly levels: readonly NormalVarianceMipLevel[];
}

export interface BakeNormalVarianceInput {
  /** Full source sheet width in texels. */
  readonly width: number;
  /** Full source sheet height in texels. */
  readonly height: number;
  /** Optional inner tile width in texels (defaults to `width`). */
  readonly tileWidth?: number;
  /** Optional inner tile height in texels (defaults to `height`). */
  readonly tileHeight?: number;
  /** Optional per-side gutter thickness around each inner tile in texels (defaults to `0`). */
  readonly gutterPx?: number;
  /** Optional number of packed tiles/layers to emit (defaults to `cols * rows`). */
  readonly layerCount?: number;
  /** Optional RGBA8 sRGB baseColor + coverage alpha buffer matching `width * height * 4`. */
  readonly baseColor?: Uint8Array;
  /** Required RGBA8 linear ORM(H) buffer matching `width * height * 4`. */
  readonly orm: Uint8Array;
  /** Required RGBA8 OpenGL/glTF tangent-space normal buffer matching `width * height * 4`. */
  readonly normal: Uint8Array;
}

export interface BakeNormalVarianceResult {
  readonly layers: readonly NormalVarianceLayerChain[];
  /** Peak working scratch bytes allocated during reduction (excluding returned level buffers). */
  readonly peakScratchBytes: number;
}

// Accumulator layout per texel:
// [mx, my, mz, w, ao, alpha2, metal, height, normA, count, (linR, linG, linB, alpha)]
const ACC_MX = 0;
const ACC_MY = 1;
const ACC_MZ = 2;
const ACC_W = 3;
const ACC_AO = 4;
const ACC_ALPHA2 = 5;
const ACC_METAL = 6;
const ACC_HEIGHT = 7;
const ACC_NORMA = 8;
const ACC_COUNT = 9;
const ACC_LIN_R = 10;
const ACC_LIN_G = 11;
const ACC_LIN_B = 12;
const ACC_ALPHA = 13;
const STRIDE_BASE = 10;
const STRIDE_WITH_COLOR = 14;

const NORMAL_MOMENT_EPS = 1e-12;
const NORMAL_DECODE_EPS = 1e-6;
const BYTE_INV = 1 / 255;

const nextMipDim = (dim: number): number => Math.max(1, (dim + 1) >> 1);

const assertPosInt = (name: string, value: number): void => {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer (got ${String(value)}).`);
  }
};

const assertNonNegInt = (name: string, value: number): void => {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer (got ${String(value)}).`);
  }
};

interface ResolvedBakeGrid {
  readonly width: number;
  readonly height: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly gutterPx: number;
  readonly slotWidth: number;
  readonly slotHeight: number;
  readonly cols: number;
  readonly layerCount: number;
  readonly hasColor: boolean;
  readonly stride: number;
}

const resolveBakeGrid = (input: BakeNormalVarianceInput): ResolvedBakeGrid => {
  const { width, height } = input;
  const tileWidth = input.tileWidth ?? width;
  const tileHeight = input.tileHeight ?? height;
  const gutterPx = input.gutterPx ?? 0;
  assertPosInt('width', width);
  assertPosInt('height', height);
  assertPosInt('tileWidth', tileWidth);
  assertPosInt('tileHeight', tileHeight);
  assertNonNegInt('gutterPx', gutterPx);
  const slotWidth = tileWidth + gutterPx * 2;
  const slotHeight = tileHeight + gutterPx * 2;
  if (width % slotWidth !== 0 || height % slotHeight !== 0) {
    throw new RangeError(
      `Atlas ${width}x${height} is not an exact grid of ${slotWidth}x${slotHeight} slots.`,
    );
  }
  const cols = width / slotWidth;
  const maxLayers = cols * (height / slotHeight);
  const layerCount = input.layerCount ?? maxLayers;
  if (!Number.isSafeInteger(layerCount) || layerCount < 1 || layerCount > maxLayers) {
    throw new RangeError(`layerCount ${String(layerCount)} is out of range [1, ${maxLayers}].`);
  }
  const expectedBytes = width * height * 4;
  if (input.normal.byteLength !== expectedBytes || input.orm.byteLength !== expectedBytes) {
    throw new RangeError(`normal and orm buffers must contain exactly ${expectedBytes} bytes.`);
  }
  const hasColor = input.baseColor !== undefined;
  if (hasColor && input.baseColor!.byteLength !== expectedBytes) {
    throw new RangeError(`baseColor buffer must contain exactly ${expectedBytes} bytes.`);
  }
  return {
    width,
    height,
    tileWidth,
    tileHeight,
    gutterPx,
    slotWidth,
    slotHeight,
    cols,
    layerCount,
    hasColor,
    stride: hasColor ? STRIDE_WITH_COLOR : STRIDE_BASE,
  };
};

/**
 * Bounded Toksvig variance combination in the GGX slope domain (`alpha = r^2`, `alpha^2 = r^4`).
 * From Toksvig (2004) eq. 14 mapped through Walter et al. (2007) `s = 2 / alpha^2 - 2`:
 * `1 / s' = 1 / s + (1 - R) / R`, algebraically simplified without singularity at `R = 0` to:
 * `alpha2Out = (R * alpha2 + 2 * (1 - R) * (1 - alpha2)) / (R + 2 * (1 - R) * (1 - alpha2))`.
 * - Flat identity: `R = 1` -> `alpha2Out = alpha2`.
 * - Opposing/cancelled vectors: `R = 0` -> `alpha2Out = 1` (finite, no division by zero).
 * - Strictly monotonic in `R` over `[0, 1]` for every `alpha2 < 1`, bounded to `[alpha2, 1]`.
 */
const combineToksvigSlopeVariance = (baseAlpha2: number, momentLength: number): number => {
  const a2 = clamp01(baseAlpha2);
  if (a2 >= 1) return 1;
  const r = clamp01(momentLength);
  if (1 - r <= NORMAL_MOMENT_EPS) return a2;
  const v = 2 * (1 - r) * (1 - a2);
  const denom = r + v;
  return denom <= NORMAL_MOMENT_EPS ? 1 : clamp01((r * a2 + v) / denom);
};

const copyLevelZero = (
  input: BakeNormalVarianceInput,
  grid: ResolvedBakeGrid,
  originX: number,
  originY: number,
): NormalVarianceMipLevel => {
  const { tileWidth, tileHeight, width, hasColor } = grid;
  const outBytes = tileWidth * tileHeight * 4;
  const rowBytes = tileWidth * 4;
  const normal = new Uint8Array(outBytes);
  const orm = new Uint8Array(outBytes);
  const baseColor = hasColor ? new Uint8Array(outBytes) : undefined;
  for (let y = 0; y < tileHeight; y += 1) {
    const srcStart = ((originY + y) * width + originX) * 4;
    const srcEnd = srcStart + rowBytes;
    const dstStart = y * rowBytes;
    normal.set(input.normal.subarray(srcStart, srcEnd), dstStart);
    orm.set(input.orm.subarray(srcStart, srcEnd), dstStart);
    if (baseColor) baseColor.set(input.baseColor!.subarray(srcStart, srcEnd), dstStart);
  }
  return baseColor
    ? { level: 0, width: tileWidth, height: tileHeight, normal, orm, baseColor }
    : { level: 0, width: tileWidth, height: tileHeight, normal, orm };
};

const accumulateTexel = (
  acc: Float64Array,
  dstOff: number,
  srcOff: number,
  normal: Uint8Array,
  orm: Uint8Array,
  baseColor: Uint8Array | undefined,
): void => {
  const w = baseColor ? baseColor[srcOff + 3]! : 255;
  acc[dstOff + ACC_NORMA] = acc[dstOff + ACC_NORMA]! + normal[srcOff + 3]!;
  acc[dstOff + ACC_COUNT] = acc[dstOff + ACC_COUNT]! + 1;
  if (baseColor) acc[dstOff + ACC_ALPHA] = acc[dstOff + ACC_ALPHA]! + w;
  if (w === 0) return;

  const rawX = (normal[srcOff]! - 128) / 127;
  const rawY = (normal[srcOff + 1]! - 128) / 127;
  const rawZ = (normal[srcOff + 2]! - 128) / 127;
  const rawLen = Math.hypot(rawX, rawY, rawZ);
  const invLen = rawLen > NORMAL_DECODE_EPS ? 1 / rawLen : 0;
  const nx = invLen > 0 ? rawX * invLen : 0;
  const ny = invLen > 0 ? rawY * invLen : 0;
  const nz = invLen > 0 ? rawZ * invLen : 1;

  acc[dstOff + ACC_MX] = acc[dstOff + ACC_MX]! + w * nx;
  acc[dstOff + ACC_MY] = acc[dstOff + ACC_MY]! + w * ny;
  acc[dstOff + ACC_MZ] = acc[dstOff + ACC_MZ]! + w * nz;
  acc[dstOff + ACC_W] = acc[dstOff + ACC_W]! + w;

  const r = orm[srcOff + 1]! * BYTE_INV;
  const r2 = r * r;
  acc[dstOff + ACC_AO] = acc[dstOff + ACC_AO]! + w * orm[srcOff]!;
  acc[dstOff + ACC_ALPHA2] = acc[dstOff + ACC_ALPHA2]! + w * r2 * r2;
  acc[dstOff + ACC_METAL] = acc[dstOff + ACC_METAL]! + w * orm[srcOff + 2]!;
  acc[dstOff + ACC_HEIGHT] = acc[dstOff + ACC_HEIGHT]! + w * orm[srcOff + 3]!;

  if (baseColor) {
    acc[dstOff + ACC_LIN_R] =
      acc[dstOff + ACC_LIN_R]! + w * SRGB_BYTE_TO_LINEAR[baseColor[srcOff]!]!;
    acc[dstOff + ACC_LIN_G] =
      acc[dstOff + ACC_LIN_G]! + w * SRGB_BYTE_TO_LINEAR[baseColor[srcOff + 1]!]!;
    acc[dstOff + ACC_LIN_B] =
      acc[dstOff + ACC_LIN_B]! + w * SRGB_BYTE_TO_LINEAR[baseColor[srcOff + 2]!]!;
  }
};

const reduceBaseToLevel1 = (
  level0: NormalVarianceMipLevel,
  dst: Float64Array,
  dstW: number,
  dstH: number,
  stride: number,
): void => {
  const { width: srcW, height: srcH, normal, orm, baseColor } = level0;
  for (let y = 0; y < dstH; y += 1) {
    const sy0 = y * 2;
    const sy1 = Math.min(srcH, sy0 + 2);
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = x * 2;
      const sx1 = Math.min(srcW, sx0 + 2);
      const dstOff = (y * dstW + x) * stride;
      dst.fill(0, dstOff, dstOff + stride);
      for (let sy = sy0; sy < sy1; sy += 1) {
        const rowOff = sy * srcW;
        for (let sx = sx0; sx < sx1; sx += 1) {
          accumulateTexel(dst, dstOff, (rowOff + sx) * 4, normal, orm, baseColor);
        }
      }
    }
  }
};

const addCell = (
  dst: Float64Array,
  dstOff: number,
  src: Float64Array,
  srcOff: number,
  stride: number,
): void => {
  for (let k = 0; k < stride; k += 1) {
    dst[dstOff + k] = dst[dstOff + k]! + src[srcOff + k]!;
  }
};

const reduceSums = (
  src: Float64Array,
  srcW: number,
  srcH: number,
  dst: Float64Array,
  dstW: number,
  dstH: number,
  stride: number,
): void => {
  for (let y = 0; y < dstH; y += 1) {
    const sy0 = y * 2;
    const sy1 = Math.min(srcH, sy0 + 2);
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = x * 2;
      const sx1 = Math.min(srcW, sx0 + 2);
      const dstOff = (y * dstW + x) * stride;
      dst.fill(0, dstOff, dstOff + stride);
      for (let sy = sy0; sy < sy1; sy += 1) {
        const rowOff = sy * srcW;
        for (let sx = sx0; sx < sx1; sx += 1) {
          addCell(dst, dstOff, src, (rowOff + sx) * stride, stride);
        }
      }
    }
  }
};

const writeVoidTexel = (
  o: number,
  normA: number,
  normal: Uint8Array,
  orm: Uint8Array,
  baseColor: Uint8Array | undefined,
): void => {
  normal[o] = 128;
  normal[o + 1] = 128;
  normal[o + 2] = 255;
  normal[o + 3] = normA;
  orm[o] = 255;
  orm[o + 1] = 255;
  orm[o + 2] = 0;
  orm[o + 3] = 0;
  if (baseColor) {
    baseColor[o] = 0;
    baseColor[o + 1] = 0;
    baseColor[o + 2] = 0;
    baseColor[o + 3] = 0;
  }
};

const emitTexel = (
  a: number,
  o: number,
  acc: Float64Array,
  normal: Uint8Array,
  orm: Uint8Array,
  baseColor: Uint8Array | undefined,
): void => {
  const w = acc[a + ACC_W]!;
  const count = acc[a + ACC_COUNT]!;
  const normA = count > 0 ? clampByte(acc[a + ACC_NORMA]! / count) : 255;
  if (w === 0) {
    writeVoidTexel(o, normA, normal, orm, baseColor);
    return;
  }
  const mx = acc[a + ACC_MX]!;
  const my = acc[a + ACC_MY]!;
  const mz = acc[a + ACC_MZ]!;
  const sumLen = Math.hypot(mx, my, mz);
  const invW = 1 / w;
  const momentLength = clamp01(sumLen * invW);
  if (sumLen > NORMAL_MOMENT_EPS * w) {
    const invN = 1 / sumLen;
    normal[o] = clampByte(mx * invN * 127 + 128);
    normal[o + 1] = clampByte(my * invN * 127 + 128);
    normal[o + 2] = clampByte(mz * invN * 127 + 128);
  } else {
    normal[o] = 128;
    normal[o + 1] = 128;
    normal[o + 2] = 255;
  }
  normal[o + 3] = normA;

  const baseAlpha2 = acc[a + ACC_ALPHA2]! * invW;
  const outRoughness = Math.sqrt(Math.sqrt(combineToksvigSlopeVariance(baseAlpha2, momentLength)));
  orm[o] = clampByte(acc[a + ACC_AO]! * invW);
  orm[o + 1] = clampByte(outRoughness * 255);
  orm[o + 2] = clampByte(acc[a + ACC_METAL]! * invW);
  orm[o + 3] = clampByte(acc[a + ACC_HEIGHT]! * invW);

  if (baseColor) {
    baseColor[o] = clampByte(linearChannelToSrgb(acc[a + ACC_LIN_R]! * invW) * 255);
    baseColor[o + 1] = clampByte(linearChannelToSrgb(acc[a + ACC_LIN_G]! * invW) * 255);
    baseColor[o + 2] = clampByte(linearChannelToSrgb(acc[a + ACC_LIN_B]! * invW) * 255);
    baseColor[o + 3] = count > 0 ? clampByte(acc[a + ACC_ALPHA]! / count) : 0;
  }
};

const emitLevel = (
  level: number,
  width: number,
  height: number,
  acc: Float64Array,
  stride: number,
  hasColor: boolean,
): NormalVarianceMipLevel => {
  const texelCount = width * height;
  const normal = new Uint8Array(texelCount * 4);
  const orm = new Uint8Array(texelCount * 4);
  const baseColor = hasColor ? new Uint8Array(texelCount * 4) : undefined;
  for (let i = 0; i < texelCount; i += 1) {
    emitTexel(i * stride, i * 4, acc, normal, orm, baseColor);
  }
  return baseColor
    ? { level, width, height, normal, orm, baseColor }
    : { level, width, height, normal, orm };
};

/**
 * Bake complete mip chains per isolated tile/layer by carrying unnormalized coverage-weighted
 * unit-normal first moments and native GGX slope variances (`r^4`) across `ceil(dim / 2)`
 * binary reductions down to a `1x1` tail. Normal variance is derived once per emitted level
 * via bounded Toksvig and combined once with native GGX roughness; only output normals are
 * normalized.
 */
export const bakeNormalVarianceMipChain = (
  input: BakeNormalVarianceInput,
): BakeNormalVarianceResult => {
  const grid = resolveBakeGrid(input);
  const {
    tileWidth,
    tileHeight,
    gutterPx,
    slotWidth,
    slotHeight,
    cols,
    layerCount,
    stride,
    hasColor,
  } = grid;
  const needReduce = tileWidth > 1 || tileHeight > 1;
  const l1W = nextMipDim(tileWidth);
  const l1H = nextMipDim(tileHeight);
  const l2W = nextMipDim(l1W);
  const l2H = nextMipDim(l1H);
  const needBufB = needReduce && (l1W > 1 || l1H > 1);
  const bufA = needReduce ? new Float64Array(l1W * l1H * stride) : new Float64Array(0);
  const bufB = needBufB ? new Float64Array(l2W * l2H * stride) : new Float64Array(0);
  const peakScratchBytes = bufA.byteLength + bufB.byteLength;
  const layers: NormalVarianceLayerChain[] = [];

  for (let layer = 0; layer < layerCount; layer += 1) {
    const col = layer % cols;
    const row = Math.floor(layer / cols);
    const originX = col * slotWidth + gutterPx;
    const originY = row * slotHeight + gutterPx;
    const level0 = copyLevelZero(input, grid, originX, originY);
    const levels: NormalVarianceMipLevel[] = [level0];
    if (needReduce) {
      let curW = l1W;
      let curH = l1H;
      let src = bufA;
      let dst = bufB;
      reduceBaseToLevel1(level0, src, curW, curH, stride);
      levels.push(emitLevel(1, curW, curH, src, stride, hasColor));
      for (let level = 2; curW > 1 || curH > 1; level += 1) {
        const nextW = nextMipDim(curW);
        const nextH = nextMipDim(curH);
        reduceSums(src, curW, curH, dst, nextW, nextH, stride);
        levels.push(emitLevel(level, nextW, nextH, dst, stride, hasColor));
        curW = nextW;
        curH = nextH;
        const swap = src;
        src = dst;
        dst = swap;
      }
    }
    layers.push({ layer, levels });
  }
  return { layers, peakScratchBytes };
};
