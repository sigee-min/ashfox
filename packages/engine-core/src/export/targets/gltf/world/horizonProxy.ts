import { smoothstep } from '@ashfox/internal-contracts';
import type { WorldProduct } from '../../../../compiler/world/contract';
import {
  ridgedMultifractal2d,
  sampleGridBilinear,
  warpedRidged2d,
} from '../../../../compiler/world/noise';
import { oceanSurface } from '../../../../compiler/world/waterSurface';
import { fbm2d } from '../../../../math/noise';
import { parseHexRgbBytes } from '../../../../textures/color';
import { sourceTable } from './surfaceRegistry';
import { oceanPadding } from './worldOceanBed';
import { appendOceanTile } from './worldOceanMesh';
import type { HorizonMesh } from './worldLodRing';

type Rgb = readonly [number, number, number];

export const HORIZON_RAMP_ROWS = 16;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => {
  const k = clamp01(t);
  return [
    Math.round(a[0] + (b[0] - a[0]) * k),
    Math.round(a[1] + (b[1] - a[1]) * k),
    Math.round(a[2] + (b[2] - a[2]) * k),
  ];
};

const scaleRgb = (c: Rgb, f: number): Rgb => [
  Math.max(0, Math.min(255, Math.round(c[0] * f))),
  Math.max(0, Math.min(255, Math.round(c[1] * f))),
  Math.max(0, Math.min(255, Math.round(c[2] * f))),
];

/** Builds a 16-stop cohesive vertical elevation/slope ramp from the world's real biome palette. */
const buildBiomeHorizonRamp = (
  baseRgb: Rgb,
  rockRgb: Rgb,
  horizonRgb: Rgb,
  isSubmerged: boolean,
): readonly Rgb[] => {
  if (isSubmerged) {
    const deep = scaleRgb(baseRgb, 0.45);
    const shoal = mixRgb(baseRgb, horizonRgb, 0.32);
    return Array.from({ length: HORIZON_RAMP_ROWS }, (_, i) =>
      mixRgb(deep, shoal, i / (HORIZON_RAMP_ROWS - 1)),
    );
  }
  const anchors: readonly (readonly [number, Rgb])[] = [
    [0, scaleRgb(baseRgb, 0.54)],
    [0.2, scaleRgb(mixRgb(baseRgb, horizonRgb, 0.14), 0.78)],
    [0.4, mixRgb(baseRgb, horizonRgb, 0.22)],
    [0.6, mixRgb(baseRgb, rockRgb, 0.46)],
    [0.8, scaleRgb(mixRgb(rockRgb, baseRgb, 0.32), 0.88)],
    [1, mixRgb(rockRgb, horizonRgb, 0.32)],
  ];
  return Array.from({ length: HORIZON_RAMP_ROWS }, (_, i) => {
    const t = i / (HORIZON_RAMP_ROWS - 1);
    for (let k = 0; k < anchors.length - 1; k += 1) {
      const [t0, c0] = anchors[k]!;
      const [t1, c1] = anchors[k + 1]!;
      if (t <= t1) return mixRgb(c0, c1, (t - t0) / (t1 - t0));
    }
    return anchors[anchors.length - 1]![1];
  });
};

const sampleBorderRelaxedHeight = (
  hf: WorldProduct['heightfield'],
  cx: number,
  cz: number,
  edgeDist: number,
): number => {
  const half = hf.size * 0.5;
  const center = sampleGridBilinear(hf.heights, hf.gridSize, hf.size, cx, cz);
  const spread = Math.min(half * 0.75, edgeDist * 0.72);
  if (spread <= 2) return center;
  const clamp = (v: number) => Math.max(-half, Math.min(half, v));
  const atX = Math.abs(cx) >= half - 1e-3;
  const atZ = Math.abs(cz) >= half - 1e-3;
  if (atX && !atZ) {
    return (
      center * 0.5 +
      sampleGridBilinear(hf.heights, hf.gridSize, hf.size, cx, clamp(cz - spread)) * 0.25 +
      sampleGridBilinear(hf.heights, hf.gridSize, hf.size, cx, clamp(cz + spread)) * 0.25
    );
  }
  if (atZ && !atX) {
    return (
      center * 0.5 +
      sampleGridBilinear(hf.heights, hf.gridSize, hf.size, clamp(cx - spread), cz) * 0.25 +
      sampleGridBilinear(hf.heights, hf.gridSize, hf.size, clamp(cx + spread), cz) * 0.25
    );
  }
  return (
    center * 0.5 +
    sampleGridBilinear(hf.heights, hf.gridSize, hf.size, clamp(cx - spread), cz) * 0.125 +
    sampleGridBilinear(hf.heights, hf.gridSize, hf.size, clamp(cx + spread), cz) * 0.125 +
    sampleGridBilinear(hf.heights, hf.gridSize, hf.size, cx, clamp(cz - spread)) * 0.125 +
    sampleGridBilinear(hf.heights, hf.gridSize, hf.size, cx, clamp(cz + spread)) * 0.125
  );
};

/** Continuous outer heightfield anchored seamlessly to the playable border elevation. */
const sampleHorizonOuterHeight = (product: WorldProduct, wx: number, wz: number): number => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const cx = Math.max(-half, Math.min(half, wx));
  const cz = Math.max(-half, Math.min(half, wz));
  const edgeDist = Math.hypot(wx - cx, wz - cz);
  if (edgeDist <= 1e-4) return sampleGridBilinear(hf.heights, hf.gridSize, hf.size, cx, cz);
  const borderH = sampleBorderRelaxedHeight(hf, cx, cz, edgeDist);
  const seed = product.source.terrain.seed;
  if (product.source.terrain.edge === 'ocean') {
    const nearBlend = smoothstep(0, 96, edgeDist);
    const farBlend = smoothstep(300, 920, edgeDist);
    const seaFloor = hf.oceanFloor;
    if (farBlend <= 1e-4) return borderH * (1 - nearBlend) + seaFloor * nearBlend;
    const contMask = smoothstep(0.14, 0.58, fbm2d(wx * 0.0017, wz * 0.0017, seed + 2203, 3));
    const ridge = warpedRidged2d(wx, wz, 0.0028, seed + 2411, 90, 4);
    const spur = ridgedMultifractal2d(wx * 0.0062, wz * 0.0062, seed + 2617, 3);
    const farPeak = seaFloor + contMask * farBlend * (26 + ridge * 120 + spur * 34);
    return borderH * (1 - nearBlend) + farPeak * nearBlend;
  }
  const baseRelief = Math.max(24, Math.min(104, hf.heightMax - hf.seaLevel));
  const nearLift = smoothstep(0, 260, edgeDist);
  const farLift = smoothstep(140, 860, edgeDist);
  const roll = fbm2d(wx * 0.0021, wz * 0.0021, seed + 1601, 3) * 0.5 + 0.5;
  const ridge = warpedRidged2d(wx, wz, 0.0023, seed + 1409, 95, 4);
  const spur = ridgedMultifractal2d(wx * 0.0064, wz * 0.0064, seed + 1877, 4);
  const gully = fbm2d(wx * 0.011, wz * 0.011, seed + 2089, 2) * 0.5 + 0.5;
  const shape = roll * 0.26 + ridge * 0.42 + spur * 0.22 + gully * 0.1;
  const ridgeTarget =
    hf.seaLevel +
    Math.max(4, borderH - hf.seaLevel) * 0.68 +
    shape * baseRelief * (0.48 + 0.96 * farLift);
  return borderH * (1 - nearLift) + ridgeTarget * nearLift;
};

/** Ring subdivision count per virtual chunk tile (strictly nesting across adjacent rings). */
const horizonRingSubSteps = (cx: number, cz: number, hf: WorldProduct['heightfield']): number => {
  const cs = hf.chunkSize;
  if (cs < 64) return 1;
  const distX = cx < 0 ? -cx : cx >= hf.chunksPerAxis ? cx - hf.chunksPerAxis + 1 : 0;
  const distZ = cz < 0 ? -cz : cz >= hf.chunksPerAxis ? cz - hf.chunksPerAxis + 1 : 0;
  const dist = Math.max(distX, distZ);
  if (dist === 1) return Math.min(8, Math.max(4, Math.floor(cs / 8)));
  if (dist === 2) return 4;
  if (dist <= 4) return 2;
  return 1;
};

const stepAtPoint = (hf: WorldProduct['heightfield'], wx: number, wz: number): number => {
  const half = hf.size * 0.5;
  const cs = hf.chunkSize;
  const cx = Math.floor((wx + half) / cs);
  const cz = Math.floor((wz + half) / cs);
  if (cx >= 0 && cx < hf.chunksPerAxis && cz >= 0 && cz < hf.chunksPerAxis) {
    return cs / horizonRingSubSteps(-1, 0, hf);
  }
  return cs / horizonRingSubSteps(cx, cz, hf);
};

// Snaps edge vertices shared with a coarser neighboring ring onto the linear span between
// coarse endpoints so every ring transition stays watertight with zero cracks or T-junctions.
const sampleStitchedHeight = (
  product: WorldProduct,
  wx: number,
  wz: number,
  step: number,
  localEdge: 'none' | 'x' | 'z',
  cellIndex: number,
): number => {
  if (localEdge === 'none') return sampleHorizonOuterHeight(product, wx, wz);
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const probeOffset = step * 0.5;
  const isCorner = cellIndex === 0;
  if (isCorner) return sampleHorizonOuterHeight(product, wx, wz);
  const nStep =
    localEdge === 'x'
      ? Math.max(stepAtPoint(hf, wx + probeOffset, wz), stepAtPoint(hf, wx - probeOffset, wz))
      : Math.max(stepAtPoint(hf, wx, wz + probeOffset), stepAtPoint(hf, wx, wz - probeOffset));
  if (nStep <= step * 1.001) return sampleHorizonOuterHeight(product, wx, wz);
  const along = localEdge === 'x' ? wz : wx;
  const c0 = Math.floor((along + half + 1e-6) / nStep) * nStep - half;
  const c1 = c0 + nStep;
  const t = clamp01((along - c0) / nStep);
  const h0 =
    localEdge === 'x'
      ? sampleHorizonOuterHeight(product, wx, c0)
      : sampleHorizonOuterHeight(product, c0, wz);
  const h1 =
    localEdge === 'x'
      ? sampleHorizonOuterHeight(product, wx, c1)
      : sampleHorizonOuterHeight(product, c1, wz);
  return h0 * (1 - t) + h1 * t;
};

const computeAnalyticNormal = (
  product: WorldProduct,
  wx: number,
  wz: number,
  step: number,
): readonly [number, number, number] => {
  const eps = Math.max(4, step * 0.5);
  const hL = sampleHorizonOuterHeight(product, wx - eps, wz);
  const hR = sampleHorizonOuterHeight(product, wx + eps, wz);
  const hD = sampleHorizonOuterHeight(product, wx, wz - eps);
  const hU = sampleHorizonOuterHeight(product, wx, wz + eps);
  const dx = (hR - hL) / (2 * eps);
  const dz = (hU - hD) / (2 * eps);
  const len = Math.hypot(-dx, 1, -dz) || 1;
  return [-dx / len, 1 / len, -dz / len];
};

export interface HorizonRampAllocator {
  readonly addRamp: (stops: readonly Rgb[]) => number;
}

const resolvePrimaryLandBiome = (
  hf: WorldProduct['heightfield'],
  exposedIndices: ReadonlySet<number>,
): number => {
  const counts = new Uint32Array(hf.biomeProfiles.length);
  for (let i = 0; i < hf.biomes.length; i += 1) {
    const bi = hf.biomes[i]!;
    const h = hf.heights[i]!;
    if (h <= hf.seaLevel + 0.5) continue;
    counts[bi] = (counts[bi] ?? 0) + 1;
  }
  let best = -1;
  let bestCount = -1;
  for (let i = 0; i < counts.length; i += 1) {
    if (exposedIndices.has(i)) continue;
    if (counts[i]! > bestCount) {
      bestCount = counts[i]!;
      best = i;
    }
  }
  if (best >= 0 && bestCount > 0) return best;
  best = 0;
  bestCount = -1;
  for (let i = 0; i < counts.length; i += 1) {
    if (counts[i]! > bestCount) {
      bestCount = counts[i]!;
      best = i;
    }
  }
  return best;
};

const buildOuterBiomeRamps = (
  product: WorldProduct,
  allocator: HorizonRampAllocator,
): { readonly land: number; readonly sea: number } => {
  const hf = product.heightfield;
  const table = sourceTable(product);
  const exposedIndices = new Set(hf.climateProfiles.map((c) => c.exposed));
  const primaryIdx = resolvePrimaryLandBiome(hf, exposedIndices);
  const primaryProfile = hf.biomeProfiles[primaryIdx]!;
  const primarySlot = table.index(primaryProfile.base);
  const primaryBase = table.albedo[primarySlot] ?? [110, 122, 104];
  const primaryStrata = table.biomeStrata?.[primaryIdx] ?? table.strata[primarySlot]!;
  const primaryRock = table.albedo[primaryStrata[1]] ?? primaryBase;
  const primaryHorizon = parseHexRgbBytes(primaryProfile.horizon) ?? primaryBase;
  // Use one cohesive world-palette ramp for outer land and one for outer sea so distant ridges
  // never extrude radial barcode stripes from clamped border biome pixels.
  const seaIdx = hf.climateProfiles[hf.primaryClimate]?.submerged ?? primaryIdx;
  const seaProfile = hf.biomeProfiles[seaIdx] ?? primaryProfile;
  const seaBase = table.albedo[table.index(seaProfile.base)] ?? primaryBase;
  const seaHorizon = parseHexRgbBytes(seaProfile.horizon) ?? seaBase;
  return {
    land: allocator.addRamp(buildBiomeHorizonRamp(primaryBase, primaryRock, primaryHorizon, false)),
    sea: allocator.addRamp(buildBiomeHorizonRamp(seaBase, primaryRock, seaHorizon, true)),
  };
};

const pickOuterRampAndV = (
  product: WorldProduct,
  ramps: { readonly land: number; readonly sea: number },
  wx: number,
  wy: number,
  wz: number,
  ny: number,
): readonly [number, number] => {
  const hf = product.heightfield;
  const relY = wy - hf.seaLevel;
  const isOcean = product.source.terrain.edge === 'ocean';
  if (isOcean && relY <= 0.5) {
    const depthT = clamp01(1 - (hf.seaLevel - wy) / Math.max(8, hf.seaLevel - hf.oceanFloor));
    return [ramps.sea, depthT];
  }
  const slope = clamp01(1 - ny);
  const elevSpan = Math.max(48, hf.heightMax - hf.seaLevel + 40);
  const elevT = clamp01(relY / elevSpan);
  const seed = product.source.terrain.seed;
  const bandNoise = fbm2d(wx * 0.0045, wz * 0.0045, seed + 3701, 3) * 0.22;
  const strataDetail = fbm2d(wx * 0.012, wz * 0.012, seed + 4129, 2) * 0.08;
  const v = clamp01(elevT * 0.54 + slope * 0.58 + bandNoise + strataDetail);
  return [ramps.land, v];
};

const pushBorderSkirt = (
  dst: HorizonMesh,
  product: WorldProduct,
  ramps: { readonly land: number; readonly sea: number },
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixed: number,
  a0: number,
  a1: number,
  y0: number,
  y1: number,
  edgeFloor: number,
): void => {
  const midA = (a0 + a1) * 0.5;
  const wx = axis === 'x' ? fixed : midA;
  const wz = axis === 'x' ? midA : fixed;
  const [slot, v] = pickOuterRampAndV(product, ramps, wx, Math.max(y0, y1), wz, 0.25);
  // Offset outward by 0.002 m so the skirt classifies strictly outside playable chunks without leaving a gap.
  const shifted = fixed + sign * 0.002;
  const base = dst.positions.length / 3;
  const topA = Math.max(y0, edgeFloor);
  const topB = Math.max(y1, edgeFloor);
  if (axis === 'x') {
    const nx = -sign;
    if (sign > 0) {
      dst.positions.push(
        shifted,
        edgeFloor,
        a0,
        shifted,
        edgeFloor,
        a1,
        shifted,
        topB,
        a1,
        shifted,
        topA,
        a0,
      );
    } else {
      dst.positions.push(
        shifted,
        edgeFloor,
        a1,
        shifted,
        edgeFloor,
        a0,
        shifted,
        topA,
        a0,
        shifted,
        topB,
        a1,
      );
    }
    for (let k = 0; k < 4; k += 1) {
      dst.normals.push(nx, 0, 0);
      dst.entries.push(slot);
      dst.vCoords?.push(k < 2 ? 0 : v);
    }
  } else {
    const nz = -sign;
    if (sign > 0) {
      dst.positions.push(
        a1,
        edgeFloor,
        shifted,
        a0,
        edgeFloor,
        shifted,
        a0,
        topA,
        shifted,
        a1,
        topB,
        shifted,
      );
    } else {
      dst.positions.push(
        a0,
        edgeFloor,
        shifted,
        a1,
        edgeFloor,
        shifted,
        a1,
        topB,
        shifted,
        a0,
        topA,
        shifted,
      );
    }
    for (let k = 0; k < 4; k += 1) {
      dst.normals.push(0, 0, nz);
      dst.entries.push(slot);
      dst.vCoords?.push(k < 2 ? 0 : v);
    }
  }
  dst.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
};

const emitOuterTileTriangles = (
  product: WorldProduct,
  dst: HorizonMesh,
  heights: Float32Array,
  ox: number,
  oz: number,
  subN: number,
  step: number,
  baseVertex: number,
  waterY: number | null,
): void => {
  const stride = subN + 1;
  for (let lz = 0; lz < subN; lz += 1) {
    for (let lx = 0; lx < subN; lx += 1) {
      const i00 = baseVertex + lz * stride + lx;
      const i01 = i00 + stride;
      const i10 = i00 + 1;
      const i11 = i01 + 1;
      dst.indices.push(i00, i01, i11, i00, i11, i10);
      if (waterY === null) continue;
      const minH = Math.min(
        heights[lz * stride + lx]!,
        heights[lz * stride + lx + 1]!,
        heights[(lz + 1) * stride + lx]!,
        heights[(lz + 1) * stride + lx + 1]!,
      );
      if (minH < waterY) appendOceanTile(product, dst.water, ox + lx * step, oz + lz * step, step);
    }
  }
};

const emitBorderSkirtEdge = (
  dst: HorizonMesh,
  product: WorldProduct,
  ramps: { readonly land: number; readonly sea: number },
  axis: 'x' | 'z',
  sign: 1 | -1,
  fixed: number,
  originAlong: number,
  subN: number,
  step: number,
  edgeFloor: number,
  heightAt: (i: number) => number,
): void => {
  for (let i = 0; i < subN; i += 1) {
    pushBorderSkirt(
      dst,
      product,
      ramps,
      axis,
      sign,
      fixed,
      originAlong + i * step,
      originAlong + (i + 1) * step,
      heightAt(i),
      heightAt(i + 1),
      edgeFloor,
    );
  }
};

const emitTileBorderSkirts = (
  product: WorldProduct,
  dst: HorizonMesh,
  ramps: { readonly land: number; readonly sea: number },
  heights: Float32Array,
  cx: number,
  cz: number,
  ox: number,
  oz: number,
  subN: number,
  step: number,
  edgeFloor: number,
): void => {
  const hf = product.heightfield;
  const half = hf.size * 0.5;
  const stride = subN + 1;
  const inZ = cz >= 0 && cz < hf.chunksPerAxis;
  const inX = cx >= 0 && cx < hf.chunksPerAxis;
  if (inZ && cx === -1) {
    emitBorderSkirtEdge(
      dst,
      product,
      ramps,
      'x',
      -1,
      -half,
      oz,
      subN,
      step,
      edgeFloor,
      (i) => heights[i * stride + subN]!,
    );
  } else if (inZ && cx === hf.chunksPerAxis) {
    emitBorderSkirtEdge(
      dst,
      product,
      ramps,
      'x',
      1,
      half,
      oz,
      subN,
      step,
      edgeFloor,
      (i) => heights[i * stride]!,
    );
  }
  if (inX && cz === -1) {
    emitBorderSkirtEdge(
      dst,
      product,
      ramps,
      'z',
      -1,
      -half,
      ox,
      subN,
      step,
      edgeFloor,
      (i) => heights[subN * stride + i]!,
    );
  } else if (inX && cz === hf.chunksPerAxis) {
    emitBorderSkirtEdge(
      dst,
      product,
      ramps,
      'z',
      1,
      half,
      ox,
      subN,
      step,
      edgeFloor,
      (i) => heights[i]!,
    );
  }
};

const emitOuterTerrainTile = (
  product: WorldProduct,
  dst: HorizonMesh,
  ramps: { readonly land: number; readonly sea: number },
  cx: number,
  cz: number,
  waterY: number | null,
  edgeFloor: number,
): void => {
  const hf = product.heightfield;
  const cs = hf.chunkSize;
  const half = hf.size * 0.5;
  const subN = horizonRingSubSteps(cx, cz, hf);
  const step = cs / subN;
  const ox = -half + cx * cs;
  const oz = -half + cz * cs;
  const stride = subN + 1;
  const baseVertex = dst.positions.length / 3;
  const heights = new Float32Array(stride * stride);

  for (let lz = 0; lz <= subN; lz += 1) {
    const wz = oz + lz * step;
    const onZEdge = lz === 0 || lz === subN;
    for (let lx = 0; lx <= subN; lx += 1) {
      const wx = ox + lx * step;
      const onXEdge = lx === 0 || lx === subN;
      const edgeKind = onXEdge && !onZEdge ? 'x' : onZEdge && !onXEdge ? 'z' : 'none';
      const h = sampleStitchedHeight(product, wx, wz, step, edgeKind, edgeKind === 'x' ? lz : lx);
      heights[lz * stride + lx] = h;
      const [nx, ny, nz] = computeAnalyticNormal(product, wx, wz, step);
      const [slot, v] = pickOuterRampAndV(product, ramps, wx, h, wz, ny);
      dst.positions.push(wx, h, wz);
      dst.normals.push(nx, ny, nz);
      dst.entries.push(slot);
      dst.vCoords?.push(v);
    }
  }
  emitOuterTileTriangles(product, dst, heights, ox, oz, subN, step, baseVertex, waterY);
  emitTileBorderSkirts(product, dst, ramps, heights, cx, cz, ox, oz, subN, step, edgeFloor);
};

/**
 * Generates a continuous, biome-tinted, smoothly normalled outer horizon terrain mesh
 * strictly outside `[−size/2, +size/2]²` and chunkSize-aligned to `oceanPadding`.
 */
export const appendContinuousOuterHorizon = (
  product: WorldProduct,
  dst: HorizonMesh,
  allocator: HorizonRampAllocator,
): void => {
  const hf = product.heightfield;
  const ramps = buildOuterBiomeRamps(product, allocator);
  const padChunks = oceanPadding(hf);
  const minC = -padChunks;
  const maxC = hf.chunksPerAxis - 1 + padChunks;
  const waterY = product.source.terrain.edge === 'ocean' ? oceanSurface(hf.seaLevel) : null;
  const edgeFloor = Math.min(hf.heightMin - 16, hf.seaLevel - 16, hf.oceanFloor - 8);
  dst.vCoords ??= new Array<number>(dst.entries.length).fill(0.5);
  for (let cz = minC; cz <= maxC; cz += 1) {
    const insideZ = cz >= 0 && cz < hf.chunksPerAxis;
    for (let cx = minC; cx <= maxC; cx += 1) {
      if (insideZ && cx >= 0 && cx < hf.chunksPerAxis) continue;
      emitOuterTerrainTile(product, dst, ramps, cx, cz, waterY, edgeFloor);
    }
  }
};
