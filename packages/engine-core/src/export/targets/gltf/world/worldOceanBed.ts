import { oceanSurface } from '../../../../compiler/world/waterSurface';
import { smoothstep } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import { fbm2d } from '../../../../math/noise';
import {
  ridgedMultifractal2d,
  sampleGridBilinear,
  warpedRidged2d,
} from '../../../../compiler/world/noise';
import { chunkLodSteps, worldHorizonOuterHalf } from '../../../../project/world/limits';
const sampleBorderHeight = (hf: WorldProduct['heightfield'], wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const cx = Math.max(-half, Math.min(half, wx));
  const cz = Math.max(-half, Math.min(half, wz));
  return sampleGridBilinear(hf.heights, hf.gridSize, hf.size, cx, cz);
};

const outerOceanColumnHeight = (
  hf: WorldProduct['heightfield'],
  seed: number,
  wx: number,
  wz: number,
  edgeDist: number,
  borderH: number,
): number => {
  const seaFloor = hf.oceanFloor;
  const nearBlend = smoothstep(0, 48, edgeDist);
  const farBlend = smoothstep(420, 1080, edgeDist);
  if (farBlend <= 1e-4) {
    return Math.round(borderH * (1 - nearBlend) + seaFloor * nearBlend);
  }
  const contMask = smoothstep(0.08, 0.52, fbm2d(wx * 0.0017, wz * 0.0017, seed + 2203, 3));
  const ridge = warpedRidged2d(wx, wz, 0.0026, seed + 2411, 90, 4);
  const farPeak = seaFloor + contMask * farBlend * (35 + ridge * 195);
  return Math.round(borderH * (1 - nearBlend) + farPeak * nearBlend);
};

const outerLandlockedColumnHeight = (
  hf: WorldProduct['heightfield'],
  seed: number,
  wx: number,
  wz: number,
  edgeDist: number,
  borderH: number,
): number => {
  const half = hf.size * 0.5;
  const reliefSpan = Math.max(140, (hf.heightMax - hf.seaLevel) * 1.35);
  const ridge = warpedRidged2d(wx, wz, 0.0024, seed + 1409, 110, 5);
  const spur = ridgedMultifractal2d(wx * 0.0058, wz * 0.0058, seed + 1877, 4);
  const valleyRoll = fbm2d(wx * 0.0018, wz * 0.0018, seed + 1601, 3) * 0.5 + 0.5;
  const mountainH = hf.seaLevel + 18 + valleyRoll * 42 + (ridge * 0.72 + spur * 0.28) * reliefSpan;
  const passOpen =
    wz > half && Math.abs(wx) < half * 0.55
      ? 1 - 0.55 * (1 - smoothstep(0.15, 0.55, Math.abs(wx) / half)) * smoothstep(260, 40, edgeDist)
      : 1;
  const farTarget = mountainH * passOpen;
  const blend = smoothstep(0, Math.min(110, hf.size * 0.45), edgeDist);
  const raw = borderH * (1 - blend) + farTarget * blend;
  const quant = edgeDist > 420 ? 4 : 2;
  return Math.round(raw / quant) * quant;
};

export const sampleOuterHeight = (product: WorldProduct, wx: number, wz: number): number => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  if (Math.abs(wx) < half && Math.abs(wz) < half) {
    return Math.round(sampleGridBilinear(hf.heights, hf.gridSize, hf.size, wx, wz)) - 12;
  }
  const cx = Math.max(-half, Math.min(half, wx));
  const cz = Math.max(-half, Math.min(half, wz));
  const edgeDist = Math.hypot(wx - cx, wz - cz);
  const borderH = sampleBorderHeight(hf, wx, wz);
  const seed = product.source.terrain.seed;
  return product.source.terrain.edge === 'ocean'
    ? outerOceanColumnHeight(hf, seed, wx, wz, edgeDist, borderH)
    : outerLandlockedColumnHeight(hf, seed, wx, wz, edgeDist, borderH);
};

export const outerChunkSubSteps = (
  cx: number,
  cz: number,
  hf: WorldProduct['heightfield'],
): number => {
  const { chunkSize: cs, chunksPerAxis } = hf;
  if (cs < 64) return 1;
  const distX = cx < 0 ? -cx : cx >= chunksPerAxis ? cx - chunksPerAxis + 1 : 0;
  const distZ = cz < 0 ? -cz : cz >= chunksPerAxis ? cz - chunksPerAxis + 1 : 0;
  const distChunks = Math.max(distX, distZ);
  if (distChunks > 2) return 1;
  // Both rings must nest on whole LOD0 intervals. The bed, halo and
  // mesh then agree on each column even when a quarter chunk would not.
  const columns = Math.round(cs / chunkLodSteps(hf)[0]!);
  if (distChunks === 1 && columns % 4 === 0) return 4;
  return columns % 2 === 0 ? 2 : 1;
};

/** Outer terrain is voxelized by virtual chunk. Query its actual column at either
 * side of a knot, even when the adjacent tile has a different resolution. */
const beds = new WeakMap<WorldProduct, Map<number, number>>();
export const oceanColumn = (product: WorldProduct, x: number, z: number) => {
  const hf = product.heightfield;
  const half = hf.size / 2;
  const cs = hf.chunkSize;
  const tile = (v: number) => Math.floor((v + half) / cs);
  const step = cs / outerChunkSubSteps(tile(x), tile(z), hf);
  const centre = (v: number) => (Math.floor((v + half) / step) + 0.5) * step - half;
  if (Math.max(Math.abs(x), Math.abs(z)) > oceanExtent(hf))
    return { height: hf.oceanFloor, waterLevel: oceanSurface(hf.seaLevel) };
  let cache = beds.get(product);
  if (!cache) beds.set(product, (cache = new Map()));
  const key = centre(x) * 131072 + centre(z);
  let height = cache.get(key);
  if (height === undefined) {
    height = sampleOuterHeight(product, centre(x), centre(z));
    cache.set(key, height);
  }
  return { height, waterLevel: oceanSurface(hf.seaLevel) };
};

export const oceanPadding = (hf: WorldProduct['heightfield']) => {
  const half = hf.size / 2;
  return Math.max(
    1,
    Math.round((worldHorizonOuterHalf(hf.size, hf.chunkSize) - half) / hf.chunkSize),
  );
};

export const oceanExtent = (hf: WorldProduct['heightfield']) =>
  hf.size / 2 + oceanPadding(hf) * hf.chunkSize;
