import { oceanSurface } from '../../../../compiler/world/waterSurface';
import { smoothstep } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  fbm2d,
  ridgedMultifractal2d,
  sampleGridBilinear,
  warpedRidged2d,
} from '../../../../compiler/world/noise';
import { worldHorizonOuterHalf } from '../../../../project/world/limits';
import { ATLAS_SLOT_ALBEDO, atlasSlotIndex, atlasTileIndex } from './worldAtlas';
import { chunkLodBlockSizes } from './worldBorder';
import { packWaterDepth, type GreedyMeshBuffers } from './worldBuffer';

/**
 * Chunk LOD rings: distance is measured from the camera to the nearest point of the chunk's
 * bounding sphere (`max(0, |camera - centre| - radius)`). Each tier hands over to the next
 * at `40 m` times the block size of level `k - 1`.
 */
export const RING_METRES_PER_BLOCK_M = 40;

/** Ring start distance of each chunk LOD, finest first (`extras.ashfoxLod.distances`). */
export const worldLodDistances = (
  hf: WorldProduct['heightfield'],
): readonly [number, number, number] => {
  const [b0, b1] = chunkLodBlockSizes(hf);
  return [0, RING_METRES_PER_BLOCK_M * b0!, RING_METRES_PER_BLOCK_M * b1!];
};

const expandPositionsBounds = (
  positions: readonly number[] | undefined,
  min: [number, number, number],
  max: [number, number, number],
): void => {
  if (!positions) return;
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i]!, positions[i + 1]!, positions[i + 2]!];
    if (x < min[0]) min[0] = x;
    if (x > max[0]) max[0] = x;
    if (y < min[1]) min[1] = y;
    if (y > max[1]) max[1] = y;
    if (z < min[2]) min[2] = z;
    if (z > max[2]) max[2] = z;
  }
};

/** Computes tight `[min, max]` geometry bounds covering LOD0/1/2 terrain, water, flora, and props. */
export const measureChunkBoundsFromLods = (
  lods: readonly {
    readonly terrain: { readonly positions: readonly number[] };
    readonly windows?: { readonly positions: readonly number[] };
    readonly water?: { readonly positions: readonly number[] } | null;
    readonly flora?: { readonly positions: readonly number[] } | null;
    readonly leaves?: { readonly positions: readonly number[] } | null;
  }[],
  fallbackMin: readonly [number, number, number],
  fallbackMax: readonly [number, number, number],
  expandExtras?: (min: [number, number, number], max: [number, number, number]) => void,
): {
  readonly boundsMin: readonly [number, number, number];
  readonly boundsMax: readonly [number, number, number];
  readonly sphere: readonly [number, number, number, number];
} => {
  const min: [number, number, number] = [fallbackMin[0], fallbackMin[1], fallbackMin[2]];
  const max: [number, number, number] = [fallbackMax[0], fallbackMax[1], fallbackMax[2]];
  for (const reg of lods) {
    expandPositionsBounds(reg.terrain.positions, min, max);
    expandPositionsBounds(reg.windows?.positions, min, max);
    expandPositionsBounds(reg.water?.positions, min, max);
    expandPositionsBounds(reg.flora?.positions, min, max);
    expandPositionsBounds(reg.leaves?.positions, min, max);
  }
  expandExtras?.(min, max);
  const [cx, cy, cz] = [(min[0] + max[0]) * 0.5, (min[1] + max[1]) * 0.5, (min[2] + max[2]) * 0.5];
  return {
    boundsMin: min,
    boundsMax: max,
    sphere: [cx, cy, cz, Math.hypot(max[0] - cx, max[1] - cy, max[2] - cz)],
  };
};

interface OuterHorizonTarget {
  readonly positions: number[];
  readonly normals: number[];
  readonly entries: number[];
  readonly indices: number[];
  readonly water: GreedyMeshBuffers;
}

const SLOT_GRASS = ATLAS_SLOT_ALBEDO[atlasSlotIndex('grass_top')]!;
const SLOT_MOSS = ATLAS_SLOT_ALBEDO[atlasSlotIndex('moss')]!;
const SLOT_LICHEN = ATLAS_SLOT_ALBEDO[atlasSlotIndex('tundra_lichen')]!;
const SLOT_ROCK = ATLAS_SLOT_ALBEDO[atlasSlotIndex('alpine_rock')]!;
const SLOT_CLIFF = ATLAS_SLOT_ALBEDO[atlasSlotIndex('alpine_cliff')]!;
const SLOT_TERRACOTTA = ATLAS_SLOT_ALBEDO[atlasSlotIndex('terracotta')]!;
const SLOT_SNOW = ATLAS_SLOT_ALBEDO[atlasSlotIndex('snow_top')]!;
const SLOT_SAND = ATLAS_SLOT_ALBEDO[atlasSlotIndex('beach_sand')]!;
const SLOT_PEBBLE = ATLAS_SLOT_ALBEDO[atlasSlotIndex('riverbed_pebble')]!;
const SLOT_DIRT = ATLAS_SLOT_ALBEDO[atlasTileIndex('dirt')]!;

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

const sampleOuterHeight = (product: WorldProduct, wx: number, wz: number): number => {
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

const pickOuterAlpineSlot = (
  alt: number,
  slope: number,
  patch: number,
  snowLine: number,
): number => {
  if (alt >= snowLine && slope < 0.65) return SLOT_SNOW;
  if (slope >= 0.48 || alt >= snowLine - 14) {
    return patch > 0.28 ? SLOT_CLIFF : SLOT_ROCK;
  }
  if (alt >= 34) {
    if (patch > 0.28) return SLOT_DIRT;
    return patch < -0.18 ? SLOT_MOSS : SLOT_LICHEN;
  }
  if (patch > 0.3) return SLOT_TERRACOTTA;
  return patch < -0.18 ? SLOT_MOSS : SLOT_GRASS;
};

const pickOuterTopSlot = (
  h: number,
  maxDrop: number,
  step: number,
  seaLevel: number,
  wx: number,
  wz: number,
  seed: number,
): number => {
  const alt = h - seaLevel;
  if (alt <= -1) return SLOT_PEBBLE;
  if (alt <= 2.5) return SLOT_SAND;
  const slope = maxDrop / Math.max(1, step);
  const patch = fbm2d(wx * 0.008, wz * 0.008, seed + 3001, 2);
  return pickOuterAlpineSlot(alt, slope, patch, 74 + patch * 14);
};

const pushOuterQuad = (
  dst: OuterHorizonTarget,
  corners: readonly number[],
  normal: readonly [number, number, number],
  slot: number,
): void => {
  const base = dst.positions.length / 3;
  for (let i = 0; i < 12; i += 1) dst.positions.push(corners[i]!);
  for (let v = 0; v < 4; v += 1) {
    dst.normals.push(normal[0], normal[1], normal[2]);
    dst.entries.push(slot);
  }
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const pushOuterWaterQuad = (
  water: GreedyMeshBuffers,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  y: number,
  depth: number,
): void => {
  const base = water.positions.length / 3;
  water.positions.push(x0, y, z0, x0, y, z1, x1, y, z1, x1, y, z0);
  for (let v = 0; v < 4; v += 1) {
    water.normals.push(0, 1, 0);
    water.uv1!.push(0, 0);
    water.depth!.push(depth);
    water.cascade?.push(0, 0, 0);
  }
  water.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

interface OuterWallSegment {
  readonly axis: 'x' | 'z';
  readonly sign: 1 | -1;
  readonly fixed: number;
  readonly seg0: number;
  readonly seg1: number;
  readonly neighborH: number;
}

const neighborColumnStep = (hf: WorldProduct['heightfield'], wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const cs = hf.chunkSize;
  const cx = Math.floor((wx + half) / cs);
  const cz = Math.floor((wz + half) / cs);
  const subN =
    cx >= 0 && cx < hf.chunksPerAxis && cz >= 0 && cz < hf.chunksPerAxis
      ? 4
      : outerChunkSubSteps(cx, cz, hf.chunksPerAxis, cs);
  return cs / Math.max(1, Math.min(subN, cs));
};

const neighborColumnCenter = (coord: number, half: number, step: number): number =>
  Math.floor((coord + half + 1e-6) / step) * step - half + step * 0.5;

const collectFaceSegments = (
  product: WorldProduct,
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixed: number,
  a0: number,
  step: number,
  out: OuterWallSegment[],
): number => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const probe = fixed + sign * 0.5;
  const nStep = neighborColumnStep(
    hf,
    axis === 'x' ? probe : a0 + 0.5,
    axis === 'x' ? a0 + 0.5 : probe,
  );
  const count = nStep < step ? Math.max(1, Math.round(step / nStep)) : 1;
  const segLen = step / count;
  const nAcross = fixed + sign * nStep * 0.5;
  let minNeighbor = Infinity;
  for (let i = 0; i < count; i += 1) {
    const seg0 = a0 + i * segLen;
    const seg1 = seg0 + segLen;
    const nAlong = neighborColumnCenter(seg0, half, nStep);
    const neighborH = sampleOuterHeight(
      product,
      axis === 'x' ? nAcross : nAlong,
      axis === 'x' ? nAlong : nAcross,
    );
    if (neighborH < minNeighbor) minNeighbor = neighborH;
    out.push({ axis, sign, fixed, seg0, seg1, neighborH });
  }
  return minNeighbor;
};

const emitStitchedWall = (
  dst: OuterHorizonTarget,
  seg: OuterWallSegment,
  h: number,
  wallSlot: number,
): void => {
  if (h <= seg.neighborH) return;
  const { axis, sign, fixed, seg0, seg1, neighborH } = seg;
  if (axis === 'x') {
    const corners =
      sign > 0
        ? [fixed, neighborH, seg1, fixed, neighborH, seg0, fixed, h, seg0, fixed, h, seg1]
        : [fixed, neighborH, seg0, fixed, neighborH, seg1, fixed, h, seg1, fixed, h, seg0];
    pushOuterQuad(dst, corners, [sign, 0, 0], wallSlot);
    return;
  }
  const corners =
    sign > 0
      ? [seg0, neighborH, fixed, seg1, neighborH, fixed, seg1, h, fixed, seg0, h, fixed]
      : [seg1, neighborH, fixed, seg0, neighborH, fixed, seg0, h, fixed, seg1, h, fixed];
  pushOuterQuad(dst, corners, [0, 0, sign], wallSlot);
};

const emitOuterColumn = (
  product: WorldProduct,
  dst: OuterHorizonTarget,
  x0: number,
  z0: number,
  step: number,
  waterY: number | null,
): void => {
  const [wx, wz] = [x0 + step * 0.5, z0 + step * 0.5];
  const [x1, z1] = [x0 + step, z0 + step];
  const h = sampleOuterHeight(product, wx, wz);
  const segs: OuterWallSegment[] = [];
  const minNeighbor = Math.min(
    collectFaceSegments(product, 'x', 1, x1, z0, step, segs),
    collectFaceSegments(product, 'x', -1, x0, z0, step, segs),
    collectFaceSegments(product, 'z', 1, z1, x0, step, segs),
    collectFaceSegments(product, 'z', -1, z0, x0, step, segs),
  );
  const maxDrop = Math.max(0, h - minNeighbor);
  const sea = product.heightfield.seaLevel;
  const seed = product.source.terrain.seed;
  const topSlot = pickOuterTopSlot(h, maxDrop, step, sea, wx, wz, seed);
  pushOuterQuad(dst, [x0, h, z0, x0, h, z1, x1, h, z1, x1, h, z0], [0, 1, 0], topSlot);
  const wallSlot =
    topSlot === SLOT_TERRACOTTA
      ? SLOT_TERRACOTTA
      : maxDrop > 12 || h - sea > 28
        ? SLOT_CLIFF
        : SLOT_DIRT;
  for (const seg of segs) emitStitchedWall(dst, seg, h, wallSlot);
  if (waterY !== null && h <= sea) {
    pushOuterWaterQuad(
      dst.water,
      x0,
      z0,
      x1,
      z1,
      waterY,
      packWaterDepth(Math.max(0.5, waterY - h), 1),
    );
  }
};

const outerChunkSubSteps = (cx: number, cz: number, chunksPerAxis: number, cs: number): number => {
  if (cs < 64) return 1;
  const distX = cx < 0 ? -cx : cx >= chunksPerAxis ? cx - chunksPerAxis + 1 : 0;
  const distZ = cz < 0 ? -cz : cz >= chunksPerAxis ? cz - chunksPerAxis + 1 : 0;
  const distChunks = Math.max(distX, distZ);
  if (distChunks === 1) return 4;
  return distChunks <= 2 ? 2 : 1;
};

const emitOuterChunkTile = (
  product: WorldProduct,
  dst: OuterHorizonTarget,
  cx: number,
  cz: number,
  half: number,
  cs: number,
  waterY: number | null,
): void => {
  const subN = outerChunkSubSteps(cx, cz, product.heightfield.chunksPerAxis, cs);
  const step = cs / subN;
  const ox = -half + cx * cs;
  const oz = -half + cz * cs;
  for (let lz = 0; lz < subN; lz += 1) {
    for (let lx = 0; lx < subN; lx += 1) {
      emitOuterColumn(product, dst, ox + lx * step, oz + lz * step, step, waterY);
    }
  }
};

/**
 * Appends concentric 800m-2048m+ distant voxel mountain rings strictly aligned inside virtual
 * `chunkSize` tiles outside `[0, chunksPerAxis)^2`, preserving `#R6-18` chunk-containment.
 */
export const appendOuterHorizonRings = (product: WorldProduct, dst: OuterHorizonTarget): void => {
  const hf = product.heightfield;
  const cs = hf.chunkSize;
  const half = hf.size * 0.5;
  const padChunks = Math.max(1, Math.round((worldHorizonOuterHalf(hf.size, cs) - half) / cs));
  const minC = -padChunks;
  const maxC = hf.chunksPerAxis - 1 + padChunks;
  const waterY = product.source.terrain.edge === 'ocean' ? oceanSurface(hf.seaLevel) : null;
  for (let cz = minC; cz <= maxC; cz += 1) {
    const insideZ = cz >= 0 && cz < hf.chunksPerAxis;
    for (let cx = minC; cx <= maxC; cx += 1) {
      if (insideZ && cx >= 0 && cx < hf.chunksPerAxis) continue;
      emitOuterChunkTile(product, dst, cx, cz, half, cs, waterY);
    }
  }
};
