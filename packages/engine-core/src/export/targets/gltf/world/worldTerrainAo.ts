import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { createLazyValue } from '../../../../lazy';
import { aoQuadFlip, voxelAoLevel } from '../../../../math/voxelAo';
import { encodeCanonicalPng } from '../../../../textures/textureRecipe/png';
import { createCanonicalTextureRaster } from '../../../../textures/textureRecipe/raster';
import {
  columnGridIndex,
  isWetColumn,
  lodColumnCentre,
  sampleVoxelColumnWater,
  type ChunkColumnScratch,
} from './worldColumns';
import { sampleColumnSkyLight } from './worldSkyLight';

const LUT_WIDTH = 16;
const LUT_HEIGHT = 4;

/** 4-level voxel corner AO curve matching open (1.0) down to 3-neighbor corner (0.42). */
const TOP_AO_LEVELS: readonly [number, number, number, number] = [1.0, 0.83, 0.64, 0.42];
const UNDERWATER_AO_FACTOR = 0.78;
const SHORE_WET_FACTOR = 0.8;
const RISER_FOOT_MIN_AO = 0.6;
const RISER_CREVICE_AO = 0.72;
const RISER_WET_FACTOR = 0.78;
const STRATA_BASE_AO = 0.94;
const STRATA_AMP_AO = 0.06;

const getTerrainAoLutPng = createLazyValue<Uint8Array>(() => {
  const rgba = new Uint8Array(LUT_WIDTH * LUT_HEIGHT * 4);
  for (let y = 0; y < LUT_HEIGHT; y += 1) {
    for (let x = 0; x < LUT_WIDTH; x += 1) {
      const v = Math.round((x / (LUT_WIDTH - 1)) * 255);
      rgba.set([v, v, v, 255], (y * LUT_WIDTH + x) * 4);
    }
  }
  return encodeCanonicalPng(createCanonicalTextureRaster(LUT_WIDTH, LUT_HEIGHT, rgba));
});

/** Shared 16x4 monotonic linear ramp LUT PNG for glTF 2.0 `occlusionTexture` (0 -> 255). */
export const buildTerrainAoLutPng = (): Uint8Array => getTerrainAoLutPng();

/** Maps a linear AO factor in `[0, 1]` to a texel-center U coordinate in the 16px ramp LUT. */
const aoToLutU = (ao: number): number => (0.5 + clamp01(ao) * (LUT_WIDTH - 1)) / LUT_WIDTH;

/** Builds a 4-corner `TEXCOORD_1` tuple (`x = AO LUT U`, `y = Texture2DArray layer / 255`). */
export const aoQuadUv1 = (
  ao0: number,
  ao1 = ao0,
  ao2 = ao0,
  ao3 = ao0,
  layer = 0,
): readonly [number, number, number, number, number, number, number, number] => {
  const layerV = clamp01(layer / 255);
  return [
    aoToLutU(ao0),
    layerV,
    aoToLutU(ao1),
    layerV,
    aoToLutU(ao2),
    layerV,
    aoToLutU(ao3),
    layerV,
  ];
};

interface AoColumnSample {
  readonly height: number;
  readonly waterTop: number;
  readonly wet: boolean;
}

const DRY_OUT_OF_WORLD: AoColumnSample = {
  height: -Infinity,
  waterTop: -1e6,
  wet: false,
};

/** Samples a column in world space, returning `DRY_OUT_OF_WORLD` outside the world bounds. */
export const sampleAoColumn = (
  product: WorldProduct,
  wx: number,
  wz: number,
  stepM: number,
): AoColumnSample => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  if (wx < -half || wx >= half || wz < -half || wz >= half) return DRY_OUT_OF_WORLD;
  const cx = lodColumnCentre(hf, wx, stepM);
  const cz = lodColumnCentre(hf, wz, stepM);
  const col = sampleVoxelColumnWater(product, cx, cz);
  return {
    height: col.height,
    waterTop: col.waterLevel,
    wet: isWetColumn(col.height, col.waterLevel),
  };
};

const readGridAoColumn = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  lx: number,
  lz: number,
): AoColumnSample => {
  if (lx >= 0 && lz >= 0 && lx < n && lz < n) {
    const idx = lz * n + lx;
    const h = scratch.heights[idx]!;
    const wt = scratch.waterTops[idx]!;
    return { height: h, waterTop: wt, wet: isWetColumn(h, wt) };
  }
  return sampleAoColumn(product, originX + (lx + 0.5) * stepM, originZ + (lz + 0.5) * stepM, stepM);
};

const cornerTopAo = (
  h: number,
  wetSelf: boolean,
  nX: AoColumnSample,
  nZ: AoColumnSample,
  nC: AoColumnSample,
): number => {
  const s1: 0 | 1 = nX.height > h + 0.25 ? 1 : 0;
  const s2: 0 | 1 = nZ.height > h + 0.25 ? 1 : 0;
  const c: 0 | 1 = nC.height > h + 0.25 ? 1 : 0;
  const geom = TOP_AO_LEVELS[voxelAoLevel(s1, s2, c)]!;
  const isSameLevelWet = (col: AoColumnSample) => col.wet && Math.abs(col.height - h) <= 0.25;
  if (wetSelf || isSameLevelWet(nX) || isSameLevelWet(nZ) || isSameLevelWet(nC)) {
    return geom * UNDERWATER_AO_FACTOR;
  }
  const isShoreWet = (col: AoColumnSample) => col.wet && col.waterTop >= h - 1.25;
  if (isShoreWet(nX) || isShoreWet(nZ) || isShoreWet(nC)) return geom * SHORE_WET_FACTOR;
  return geom;
};

interface TopCornerAoResult {
  readonly uv1: readonly [number, number, number, number, number, number, number, number];
  readonly flip: boolean;
}

const cornerSkyLight = (product: WorldProduct, wx: number, wz: number, h: number): number =>
  sampleColumnSkyLight(product, columnGridIndex(product.heightfield, wx, wz), wx, wz, h);

/**
 * Computes 4-corner geometric voxel AO, gentle riverbank wet-band darkening, and AO-aware
 * diagonal flip for one LOD0 top quad (`(-x,-z), (-x,+z), (+x,+z), (+x,-z)`).
 */
/** Fuse fine 1m voxel contact AO (`0.55`) with medium 4m/10m sky-aperture occlusion (`0.45`). */
const fuseMultiScaleAo = (fineAo: number, skyAo: number): number =>
  clamp01((0.55 * fineAo + 0.45 * skyAo) * Math.min(1, 0.35 + 0.65 * skyAo));
export const computeTopCornerAo = (
  product: WorldProduct,
  scratch: ChunkColumnScratch,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  lx: number,
  lz: number,
): TopCornerAoResult => {
  const idx = lz * n + lx;
  const h = scratch.heights[idx]!;
  const wetSelf = isWetColumn(h, scratch.waterTops[idx]!);
  const xm = readGridAoColumn(product, scratch, n, originX, originZ, stepM, lx - 1, lz);
  const xp = readGridAoColumn(product, scratch, n, originX, originZ, stepM, lx + 1, lz);
  const zm = readGridAoColumn(product, scratch, n, originX, originZ, stepM, lx, lz - 1);
  const zp = readGridAoColumn(product, scratch, n, originX, originZ, stepM, lx, lz + 1);
  const mm = readGridAoColumn(product, scratch, n, originX, originZ, stepM, lx - 1, lz - 1);
  const mp = readGridAoColumn(product, scratch, n, originX, originZ, stepM, lx - 1, lz + 1);
  const pp = readGridAoColumn(product, scratch, n, originX, originZ, stepM, lx + 1, lz + 1);
  const pm = readGridAoColumn(product, scratch, n, originX, originZ, stepM, lx + 1, lz - 1);
  const x0 = originX + lx * stepM;
  const x1 = x0 + stepM;
  const z0 = originZ + lz * stepM;
  const z1 = z0 + stepM;
  // Fuse 1m fine corner contact AO (0.55) with 4m/10m multi-scale sky openness (0.45) at shared corners.
  const ao0 = fuseMultiScaleAo(
    cornerTopAo(h, wetSelf, xm, zm, mm),
    cornerSkyLight(product, x0, z0, h),
  );
  const ao1 = fuseMultiScaleAo(
    cornerTopAo(h, wetSelf, xm, zp, mp),
    cornerSkyLight(product, x0, z1, h),
  );
  const ao2 = fuseMultiScaleAo(
    cornerTopAo(h, wetSelf, xp, zp, pp),
    cornerSkyLight(product, x1, z1, h),
  );
  const ao3 = fuseMultiScaleAo(
    cornerTopAo(h, wetSelf, xp, zm, pm),
    cornerSkyLight(product, x1, z0, h),
  );
  return {
    uv1: aoQuadUv1(ao0, ao1, ao2, ao3, scratch.slots[idx]!),
    flip: aoQuadFlip(ao0, ao1, ao2, ao3),
  };
};

const riserVertexAo = (
  frontA: AoColumnSample,
  frontB: AoColumnSample,
  wy: number,
  columnTop: number,
  isRockStrata: boolean,
): number => {
  let footAo = 1;
  const floorA = frontA.height <= wy + 0.05 ? frontA.height : -Infinity;
  const floorB = frontB.height <= wy + 0.05 ? frontB.height : -Infinity;
  const floorBelow = Math.max(floorA, floorB);
  if (Number.isFinite(floorBelow) && wy - floorBelow < 1.0) {
    footAo = RISER_FOOT_MIN_AO + (1 - RISER_FOOT_MIN_AO) * clamp01(wy - floorBelow);
  }
  const hasProtrudingNeighbor = frontA.height > wy + 0.25 || frontB.height > wy + 0.25;
  const creviceAo = hasProtrudingNeighbor ? RISER_CREVICE_AO : 1;
  const nearWater =
    (frontA.wet && wy <= frontA.waterTop + 0.85) || (frontB.wet && wy <= frontB.waterTop + 0.85);
  const wetAo = nearWater ? RISER_WET_FACTOR : 1;
  const deepRock = isRockStrata || wy <= columnTop - 4;
  const strataAo = deepRock ? STRATA_BASE_AO + STRATA_AMP_AO * Math.cos(wy * Math.PI * 0.5) : 1;
  return clamp01(footAo * creviceAo * wetAo * strataAo);
};

interface RiserCornerAoResult {
  readonly uv1: readonly [number, number, number, number, number, number, number, number];
  readonly flip: boolean;
}

/**
 * Computes riser vertex AO at quad corners `[a@cy, b@cy, b@cy1, a@cy1]` using front neighbor
 * columns across chunk borders: riser-foot contact AO, crevice AO, wet-band darkening, and strata.
 */
export const computeRiserCornerAo = (
  product: WorldProduct,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixed: number,
  aCoord: number,
  bCoord: number,
  cy: number,
  cy1: number,
  stepM: number,
  columnTop: number,
  isRockStrata: boolean,
): RiserCornerAoResult => {
  const frontCoord = fixed + sign * 0.5 * stepM;
  const sampleAt = (along: number) =>
    axis === 'x'
      ? sampleAoColumn(product, frontCoord, along, stepM)
      : sampleAoColumn(product, along, frontCoord, stepM);
  const half = 0.5 * stepM;
  const aPrev = sampleAt(aCoord - half);
  const aNext = sampleAt(aCoord + half);
  const bPrev = sampleAt(bCoord - half);
  const bNext = sampleAt(bCoord + half);
  const wxMid = axis === 'x' ? fixed : (aCoord + bCoord) * 0.5;
  const wzMid = axis === 'x' ? (aCoord + bCoord) * 0.5 : fixed;
  const sky = sampleColumnSkyLight(
    product,
    columnGridIndex(product.heightfield, wxMid, wzMid),
    wxMid,
    wzMid,
    (cy + cy1) * 0.5,
  );
  const ao0 = fuseMultiScaleAo(riserVertexAo(aPrev, aNext, cy, columnTop, isRockStrata), sky);
  const ao1 = fuseMultiScaleAo(riserVertexAo(bPrev, bNext, cy, columnTop, isRockStrata), sky);
  const ao2 = fuseMultiScaleAo(riserVertexAo(bPrev, bNext, cy1, columnTop, isRockStrata), sky);
  const ao3 = fuseMultiScaleAo(riserVertexAo(aPrev, aNext, cy1, columnTop, isRockStrata), sky);
  return {
    uv1: aoQuadUv1(ao0, ao1, ao2, ao3),
    flip: aoQuadFlip(ao0, ao1, ao2, ao3),
  };
};
