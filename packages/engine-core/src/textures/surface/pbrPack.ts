import { clamp01 } from '@ashfox/internal-contracts';
import {
  MAX_PBR_MAP_BYTES,
  MAX_PBR_MAP_PX,
  isSurfaceTilePx,
  type SurfaceTilePx,
} from '../../../../library/sdk/spec/surface';
import { DEFAULT_ASHFOX_SETTINGS, type AshfoxBlockSettings } from '../../settings';
import { linearChannelToSrgb } from '../colorSpace';
import type { ProceduralSurface, ProceduralTileSize } from '../procedural/contract';
import { bakeProceduralSurface } from '../procedural/noise';
import { decodePbrPngMap, PbrPngDecodeError, type DecodedPbrPng } from '../textureRecipe/png';
import { bakeLeafCluster } from './leafCluster';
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

const wrapIdx = (v: number, n: number): number => ((v % n) + n) % n;

const CAVITY_REF_SIZE = 128;
const CAVITY_AO_FLOOR = 0.35;
const horizonSin = (dz: number, distSq: number): number =>
  dz <= 0 ? 0 : dz / Math.sqrt(dz * dz + distSq);

const cavityRadii = (size: number): number[] => {
  const radii: number[] = [];
  for (const ref of [1, 3, 6, 12]) {
    const r = Math.max(1, Math.round((ref * size) / CAVITY_REF_SIZE));
    if (radii[radii.length - 1] !== r) radii.push(r);
  }
  return radii;
};

const texelCavityOcc = (
  height01: Float32Array,
  size: number,
  x: number,
  y: number,
  radii: readonly number[],
  reliefDepthM: number,
): number => {
  const invSize = 1 / size;
  const halfRelief = reliefDepthM * 0.5;
  const rowC = y * size;
  const cScaled = height01[rowC + x]! * reliefDepthM;
  let [sE, dzE, sqE] = [0, 0, 0];
  let [sN, dzN, sqN] = [0, 0, 0];
  let [sNE, dzNE, sqNE] = [0, 0, 0];
  let [sNW, dzNW, sqNW] = [0, 0, 0];
  for (const r of radii) {
    const d = Math.max(1, Math.round(r * Math.SQRT1_2));
    const axial = r * invSize;
    const diag = d * Math.SQRT2 * invSize;
    const invAxial = 1 / axial;
    const invDiag = 1 / diag;
    const xPR = wrapIdx(x + r, size);
    const xMR = wrapIdx(x - r, size);
    const yPR = wrapIdx(y + r, size) * size;
    const yMR = wrapIdx(y - r, size) * size;
    const xPD = wrapIdx(x + d, size);
    const xMD = wrapIdx(x - d, size);
    const yPD = wrapIdx(y + d, size) * size;
    const yMD = wrapIdx(y - d, size) * size;
    let dz = (height01[rowC + xPR]! + height01[rowC + xMR]!) * halfRelief - cScaled;
    if (dz * invAxial > sE) [sE, dzE, sqE] = [dz * invAxial, dz, axial * axial];
    dz = (height01[yPR + x]! + height01[yMR + x]!) * halfRelief - cScaled;
    if (dz * invAxial > sN) [sN, dzN, sqN] = [dz * invAxial, dz, axial * axial];
    dz = (height01[yPD + xPD]! + height01[yMD + xMD]!) * halfRelief - cScaled;
    if (dz * invDiag > sNE) [sNE, dzNE, sqNE] = [dz * invDiag, dz, diag * diag];
    dz = (height01[yPD + xMD]! + height01[yMD + xPD]!) * halfRelief - cScaled;
    if (dz * invDiag > sNW) [sNW, dzNW, sqNW] = [dz * invDiag, dz, diag * diag];
  }
  return (
    (horizonSin(dzE, sqE) +
      horizonSin(dzN, sqN) +
      horizonSin(dzNE, sqNE) +
      horizonSin(dzNW, sqNW)) *
    0.25
  );
};

const bakePeriodicCavityAo = (
  height01: Float32Array,
  size: number,
  reliefDepthM: number,
  aoStrength = 1,
): Float32Array => {
  const ao = new Float32Array(size * size);
  if (size < 4 || !Number.isFinite(reliefDepthM) || reliefDepthM <= 0 || aoStrength <= 0) {
    ao.fill(1);
    return ao;
  }
  const radii = cavityRadii(size);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const occ = texelCavityOcc(height01, size, x, y, radii, reliefDepthM);
      ao[y * size + x] = Math.max(CAVITY_AO_FLOOR, clamp01(1 - occ * aoStrength));
    }
  }
  return ao;
};

const bakeConcavityBasin = (
  height01: Float32Array,
  ao: Float32Array,
  size: number,
  reliefDepthM: number,
): Float32Array => {
  const out = new Float32Array(size * size);
  if (reliefDepthM <= 0 || size < 4) return out;
  const r = Math.max(1, Math.round(size / 42));
  const depthNorm = Math.max(0.002, Math.min(0.05, reliefDepthM)) * 0.52;
  for (let y = 0; y < size; y += 1) {
    const rowC = y * size;
    const rowU = wrapIdx(y - r, size) * size;
    const rowD = wrapIdx(y + r, size) * size;
    for (let x = 0; x < size; x += 1) {
      const xl = wrapIdx(x - r, size);
      const xr = wrapIdx(x + r, size);
      const hC = height01[rowC + x]!;
      const mean =
        (height01[rowC + xl]! + height01[rowC + xr]! + height01[rowU + x]! + height01[rowD + x]!) *
        0.25;
      const concavity = Math.max(0, (mean - hC) * reliefDepthM);
      const hBasin = clamp01(concavity / depthNorm);
      const aoCavity = clamp01((1 - ao[rowC + x]!) / 0.42);
      const t = clamp01((hBasin * 0.65 + aoCavity * 0.35 - 0.14) / 0.66);
      out[rowC + x] = t * t * (3 - 2 * t);
    }
  }
  return out;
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

const sampleBilinear = (
  rgba: Uint8Array,
  srcW: number,
  srcH: number,
  u: number,
  v: number,
  channel: number,
): number => {
  const gx = u * srcW - 0.5;
  const gy = v * srcH - 0.5;
  const x0 = Math.floor(gx);
  const y0 = Math.floor(gy);
  const fx = gx - x0;
  const fy = gy - y0;
  const ix0 = wrapIdx(x0, srcW);
  const ix1 = wrapIdx(x0 + 1, srcW);
  const iy0 = wrapIdx(y0, srcH);
  const iy1 = wrapIdx(y0 + 1, srcH);
  const a = rgba[(iy0 * srcW + ix0) * 4 + channel]!;
  const b = rgba[(iy0 * srcW + ix1) * 4 + channel]!;
  const c = rgba[(iy1 * srcW + ix0) * 4 + channel]!;
  const d = rgba[(iy1 * srcW + ix1) * 4 + channel]!;
  return (a + (b - a) * fx) * (1 - fy) + (c + (d - c) * fx) * fy;
};

const resampleRgba = (src: DecodedPbrPng, targetPx: SurfaceTilePx): Uint8Array => {
  if (src.width === targetPx && src.height === targetPx) return src.rgba.slice();
  const out = new Uint8Array(targetPx * targetPx * 4);
  for (let y = 0; y < targetPx; y += 1) {
    const v = (y + 0.5) / targetPx;
    for (let x = 0; x < targetPx; x += 1) {
      const u = (x + 0.5) / targetPx;
      const dst = (y * targetPx + x) * 4;
      for (let c = 0; c < 4; c += 1) {
        out[dst + c] = Math.round(sampleBilinear(src.rgba, src.width, src.height, u, v, c));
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
  heightScale = 1,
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

  const effectiveRelief = reliefDepthM * heightScale;
  for (let i = 0; i < count; i += 1) {
    const o = i * 4;
    const h = heightRgba[o]! / 255;
    height01[i] = h;
    heightM[i] = h * effectiveRelief;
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
  const basinPotential = bakeConcavityBasin(height01, ao, size, effectiveRelief);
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
  heightScale = 1,
): ProceduralSurface => {
  const size = assertSurfaceTilePx(tilePx);
  if ('shape' in recipe) {
    return bakeLeafCluster(recipe, Math.min(256, size) as 16 | 32 | 64 | 128 | 256);
  }
  const sampler = surfaceSampler(recipe, blocks, size);
  const reliefDepthM = recipe.relief * heightScale;
  if (size <= 256) {
    return bakeProceduralSurface(
      size as ProceduralTileSize,
      recipe.metallic,
      'surface',
      reliefDepthM,
      sampler,
    );
  }
  const count = size * size;
  const rgba = new Uint8Array(count * 4);
  const height01 = new Float32Array(count);
  const roughness = new Float32Array(count);
  const regions = new Array<string>(count);
  for (let y = 0; y < size; y += 1) {
    const v = (y + 0.5) / size;
    for (let x = 0; x < size; x += 1) {
      const px = sampler((x + 0.5) / size, v, size);
      const i = y * size + x;
      const o = i * 4;
      rgba[o] = Math.round(linearChannelToSrgb(px.rgb[0]) * 255);
      rgba[o + 1] = Math.round(linearChannelToSrgb(px.rgb[1]) * 255);
      rgba[o + 2] = Math.round(linearChannelToSrgb(px.rgb[2]) * 255);
      rgba[o + 3] = 255;
      height01[i] = clamp01(px.height);
      roughness[i] = clamp01(px.roughness);
      regions[i] = 'surface';
    }
  }
  const ao = bakePeriodicCavityAo(height01, size, reliefDepthM, 1);
  const basinPotential = bakeConcavityBasin(height01, ao, size, reliefDepthM);
  const height = new Float32Array(count);
  for (let i = 0; i < count; i += 1) height[i] = height01[i]! * reliefDepthM;
  return {
    size,
    rgba,
    height,
    ao,
    basinPotential,
    roughness,
    metallic: recipe.metallic,
    reliefDepthM,
    regions,
    authored: { height: true, roughness: true },
  };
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
