import { clamp01 } from '@ashfox/internal-contracts';
import {
  MAX_PBR_MAP_BYTES,
  MAX_PBR_MAP_PX,
  isSurfaceTilePx,
  type SurfaceTilePx,
} from '../../../../library/sdk/spec/surface';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import type { ProceduralSurface } from '../procedural/contract';
import { bakeBasinPotential, bakeProceduralSurface } from '../procedural/noise';
import { decodePbrPngMap, PbrPngDecodeError, type DecodedPbrPng } from '../textureRecipe/png';
import { bakeLeafCluster } from './leafCluster';
import { wrapIdx } from './materials/shared';
import { type Texture, surfaceSampler } from './surfaceField';

export interface PbrMapBytesInput {
  readonly albedo: Uint8Array;
  readonly normal: Uint8Array;
  readonly height: Uint8Array;
  readonly orm: Uint8Array;
}

export interface ResolvedPbrMapSet {
  readonly paths: {
    readonly albedo: string;
    readonly normal: string;
    readonly height: string;
    readonly orm: string;
  };
  readonly bytes: PbrMapBytesInput;
  readonly digests: {
    readonly albedo: string;
    readonly normal: string;
    readonly height: string;
    readonly orm: string;
  };
}

type PbrPackErrorCode =
  'pbr.resolution' | 'pbr.decode' | 'pbr.dimension_mismatch' | 'pbr.channel_semantics';

export class PbrPackValidationError extends Error {
  readonly code: PbrPackErrorCode;

  constructor(code: PbrPackErrorCode, message: string) {
    super(message);
    this.name = 'PbrPackValidationError';
    this.code = code;
  }
}

export const assertSurfaceTilePx = (size: unknown, label = 'tilePx'): SurfaceTilePx => {
  if (!isSurfaceTilePx(size)) {
    throw new PbrPackValidationError(
      'pbr.resolution',
      `${label} must be one of 16 | 32 | 64 | 128 | 256 | 512, received ${String(size)}.`,
    );
  }
  return size;
};

const decodeOne = (label: string, bytes: Uint8Array): DecodedPbrPng => {
  try {
    return decodePbrPngMap(bytes, {
      maxBytes: MAX_PBR_MAP_BYTES,
      maxWidth: MAX_PBR_MAP_PX,
      maxHeight: MAX_PBR_MAP_PX,
      maxPixels: MAX_PBR_MAP_PX * MAX_PBR_MAP_PX,
    });
  } catch (error) {
    if (error instanceof PbrPngDecodeError) {
      throw new PbrPackValidationError('pbr.decode', `${label}: ${error.message}`);
    }
    throw error;
  }
};

const validateNormalMapSemantics = (normal: DecodedPbrPng): void => {
  if (normal.channels < 3) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      `normal map must be RGB or RGBA tangent-space (+Y), received ${normal.channels} channel(s).`,
    );
  }
  if (normal.hasSrgbTag) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      'normal map must be linear data without sRGB/gamma tagging.',
    );
  }
  const count = normal.width * normal.height;
  let nzSum = 0;
  let badVectors = 0;
  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    const nx = (normal.rgba[o]! / 255) * 2 - 1;
    const ny = (normal.rgba[o + 1]! / 255) * 2 - 1;
    const nz = (normal.rgba[o + 2]! / 255) * 2 - 1;
    const len = Math.hypot(nx, ny, nz);
    if (len < 0.25 || len > 1.75) badVectors += 1;
    nzSum += nz;
  }
  if (badVectors > count * 0.05) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      `normal map contains ${badVectors}/${count} non-unit tangent-space vectors.`,
    );
  }
  if (nzSum / count <= 0.1) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      'normal map mean Z component must face outward (+Z tangent-space hemisphere).',
    );
  }
};

const resampleRgba = (src: DecodedPbrPng, targetPx: SurfaceTilePx): Uint8Array => {
  // decodeOne returns a freshly allocated buffer owned exclusively by resolvePbrMapPack.
  if (src.width === targetPx && src.height === targetPx) return src.rgba;
  const out = new Uint8Array(targetPx * targetPx * 4);
  const { rgba, width: srcW, height: srcH } = src;
  const ix0 = new Int32Array(targetPx);
  const ix1 = new Int32Array(targetPx);
  const fxTab = new Float64Array(targetPx);
  for (let x = 0; x < targetPx; x += 1) {
    const gx = ((x + 0.5) / targetPx) * srcW - 0.5;
    const x0 = Math.floor(gx);
    ix0[x] = wrapIdx(x0, srcW) * 4;
    ix1[x] = wrapIdx(x0 + 1, srcW) * 4;
    fxTab[x] = gx - x0;
  }
  for (let y = 0; y < targetPx; y += 1) {
    const gy = ((y + 0.5) / targetPx) * srcH - 0.5;
    const y0 = Math.floor(gy);
    const fy = gy - y0;
    const invFy = 1 - fy;
    const r0 = wrapIdx(y0, srcH) * srcW * 4;
    const r1 = wrapIdx(y0 + 1, srcH) * srcW * 4;
    let dst = y * targetPx * 4;
    for (let x = 0; x < targetPx; x += 1, dst += 4) {
      const fx = fxTab[x]!;
      const x0 = ix0[x]!;
      const x1 = ix1[x]!;
      const p00 = r0 + x0;
      const p01 = r0 + x1;
      const p10 = r1 + x0;
      const p11 = r1 + x1;
      for (let c = 0; c < 4; c += 1) {
        const a = rgba[p00 + c]!;
        const b = rgba[p01 + c]!;
        const d0 = rgba[p10 + c]!;
        const d1 = rgba[p11 + c]!;
        out[dst + c] = Math.round((a + (b - a) * fx) * invFy + (d0 + (d1 - d0) * fx) * fy);
      }
    }
  }
  return out;
};

/** Validates, decodes, and packs an authored 4-map PNG PBR set into a canonical `ProceduralSurface`. */
export const resolvePbrMapPack = (
  maps: PbrMapBytesInput,
  tilePx: SurfaceTilePx,
  reliefDepthM: number,
): ProceduralSurface => {
  const size = assertSurfaceTilePx(tilePx);
  const albedo = decodeOne('albedo', maps.albedo);
  const normal = decodeOne('normal', maps.normal);
  const height = decodeOne('height', maps.height);
  const orm = decodeOne('orm', maps.orm);

  const dims = [
    ['albedo', albedo],
    ['normal', normal],
    ['height', height],
    ['orm', orm],
  ] as const;
  const refW = albedo.width;
  const refH = albedo.height;
  for (const [label, img] of dims) {
    if (img.width !== refW || img.height !== refH) {
      throw new PbrPackValidationError(
        'pbr.dimension_mismatch',
        `${label} dimensions ${img.width}x${img.height} do not match albedo ${refW}x${refH}.`,
      );
    }
  }
  if (albedo.channels < 3) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      `albedo map must be sRGB RGB/RGBA, received ${albedo.channels} channel(s).`,
    );
  }
  if (height.hasSrgbTag) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      'height map must be linear data without sRGB/gamma tagging.',
    );
  }
  if (orm.channels < 3) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      `orm map must be linear RGB/RGBA (R=AO, G=Roughness, B=Metallic), received ${orm.channels} channel(s).`,
    );
  }
  if (orm.hasSrgbTag) {
    throw new PbrPackValidationError(
      'pbr.channel_semantics',
      'orm map must be linear data without sRGB/gamma tagging.',
    );
  }
  validateNormalMapSemantics(normal);

  const baseRgba = resampleRgba(albedo, size);
  const normRgba = resampleRgba(normal, size);
  const heightRgba = resampleRgba(height, size);
  const ormRgba = resampleRgba(orm, size);

  const count = size * size;
  const height01 = new Float32Array(count);
  const heightM = new Float32Array(count);
  const ao = new Float32Array(count);
  const roughness = new Float32Array(count);
  const metallicMap = new Uint8Array(count);
  const normals = new Float32Array(count * 3);
  let metalSum = 0;

  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    const h = heightRgba[o]! / 255;
    height01[i] = h;
    heightM[i] = h * reliefDepthM;
    ao[i] = ormRgba[o]! / 255;
    roughness[i] = ormRgba[o + 1]! / 255;
    const mb = ormRgba[o + 2]!;
    metallicMap[i] = mb;
    metalSum += mb / 255;
    const nx = (normRgba[o]! / 255) * 2 - 1;
    const ny = (normRgba[o + 1]! / 255) * 2 - 1;
    const nz = (normRgba[o + 2]! / 255) * 2 - 1;
    const invLen = 1 / Math.max(1e-5, Math.hypot(nx, ny, nz));
    normals[i * 3] = nx * invLen;
    normals[i * 3 + 1] = ny * invLen;
    normals[i * 3 + 2] = nz * invLen;
  }
  const basinPotential = bakeBasinPotential(height01, reliefDepthM);
  return {
    size,
    rgba: baseRgba,
    height: heightM,
    reliefDepthM,
    ao,
    basinPotential,
    roughness,
    metallicMap,
    normals,
    metallic: clamp01(metalSum / Math.max(1, count)),
    regions: new Array<string>(count).fill('pbr_maps'),
    authored: { height: true, roughness: true },
  };
};

/** Natively bakes a procedural surface recipe at any `SurfaceTilePx` including 512px (zero upscaling). */
export const bakePbrSurfaceTile = (
  recipe: Texture,
  tilePx: SurfaceTilePx,
  blocks: AshfoxBlockSettings = DEFAULT_ASHFOX_SETTINGS.blocks,
  masonryCap = false,
): ProceduralSurface => {
  const size = assertSurfaceTilePx(tilePx);
  if ('shape' in recipe) {
    return bakeLeafCluster(recipe, size);
  }
  return bakeProceduralSurface(
    size,
    recipe.metallic,
    'surface',
    recipe.relief,
    surfaceSampler(recipe, blocks, size, masonryCap),
  );
};

export interface AtlasSheetSpec {
  readonly tilePx: number;
  readonly gutterPx: number;
  readonly slotPx: number;
  readonly cols: number;
  readonly rows: number;
  readonly width: number;
  readonly height: number;
}

/** Packs RGBA tiles into a guttered mip-safe 2D sheet with periodic wrap borders. */
export const packGutteredAtlasSheet = (
  tiles: readonly Uint8Array[],
  spec: AtlasSheetSpec,
): Uint8Array => {
  const out = new Uint8Array(spec.width * spec.height * 4);
  const { tilePx, gutterPx, slotPx, cols, width } = spec;
  for (let idx = 0; idx < tiles.length; idx += 1) {
    const src = tiles[idx]!;
    const ox = (idx % cols) * slotPx;
    const oy = Math.floor(idx / cols) * slotPx;
    for (let sy = 0; sy < slotPx; sy += 1) {
      const py = wrapIdx(sy - gutterPx, tilePx) * tilePx;
      let dst = ((oy + sy) * width + ox) * 4;
      for (let sx = 0; sx < slotPx; sx += 1, dst += 4) {
        const px = (py + wrapIdx(sx - gutterPx, tilePx)) * 4;
        out[dst] = src[px]!;
        out[dst + 1] = src[px + 1]!;
        out[dst + 2] = src[px + 2]!;
        out[dst + 3] = src[px + 3]!;
      }
    }
  }
  return out;
};

/** Measures maximum cross-slot color bleed across a mip level of a guttered 2D atlas sheet. */
export const measureMipBleed = (
  atlasRgba: Uint8Array,
  spec: AtlasSheetSpec,
  expectedSlotColors: readonly (readonly [number, number, number])[],
  mipLevel = 2,
): number => {
  let w = spec.width;
  let h = spec.height;
  let cur = atlasRgba;
  for (let m = 0; m < mipLevel; m += 1) {
    const nw = Math.max(1, w >> 1);
    const nh = Math.max(1, h >> 1);
    const next = new Uint8Array(nw * nh * 4);
    for (let y = 0; y < nh; y += 1) {
      for (let x = 0; x < nw; x += 1) {
        const i0 = (y * 2 * w + x * 2) * 4;
        const i1 = (y * 2 * w + Math.min(w - 1, x * 2 + 1)) * 4;
        const i2 = (Math.min(h - 1, y * 2 + 1) * w + x * 2) * 4;
        const i3 = (Math.min(h - 1, y * 2 + 1) * w + Math.min(w - 1, x * 2 + 1)) * 4;
        const d = (y * nw + x) * 4;
        for (let c = 0; c < 4; c += 1) {
          next[d + c] = Math.round((cur[i0 + c]! + cur[i1 + c]! + cur[i2 + c]! + cur[i3 + c]!) / 4);
        }
      }
    }
    cur = next;
    w = nw;
    h = nh;
  }
  const scale = 1 << mipLevel;
  const inset = Math.ceil(spec.gutterPx / scale);
  let maxErr = 0;
  for (let idx = 0; idx < expectedSlotColors.length; idx += 1) {
    const [er, eg, eb] = expectedSlotColors[idx]!;
    const x0 =
      Math.floor(((idx % spec.cols) * spec.slotPx + spec.gutterPx) / scale) + (inset > 0 ? 0 : 1);
    const y0 =
      Math.floor((Math.floor(idx / spec.cols) * spec.slotPx + spec.gutterPx) / scale) +
      (inset > 0 ? 0 : 1);
    const x1 =
      Math.floor(((idx % spec.cols) * spec.slotPx + spec.gutterPx + spec.tilePx) / scale) -
      (inset > 0 ? 0 : 1);
    const y1 =
      Math.floor(
        (Math.floor(idx / spec.cols) * spec.slotPx + spec.gutterPx + spec.tilePx) / scale,
      ) - (inset > 0 ? 0 : 1);
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const d = (y * w + x) * 4;
        maxErr = Math.max(
          maxErr,
          Math.abs(cur[d]! - er),
          Math.abs(cur[d + 1]! - eg),
          Math.abs(cur[d + 2]! - eb),
        );
      }
    }
  }
  return maxErr;
};
