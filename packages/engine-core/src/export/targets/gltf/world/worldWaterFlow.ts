import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldHeightfield, WorldProduct } from '../../../../compiler/world/contract';
import { pushQuadDepth, pushQuadFlat, pushQuadUv1, type GreedyMeshBuffers } from './worldBuffer';
import { isWetColumn } from './worldColumns';
import type { RiserDir } from './worldRisers';

interface RiverSegment {
  readonly ax: number;
  readonly az: number;
  readonly dx: number;
  readonly dz: number;
  readonly lenSq: number;
  readonly fx: number;
  readonly fz: number;
  readonly slope: number;
  readonly maxR2: number;
}

export interface WaterFlowSampler {
  /** Returns `[0, 0]` for still water or downstream XZ flow `(fx, fz)` scaled by slope speed. */
  sampleAt(wx: number, wz: number): readonly [number, number];
  /** True when `(wx, wz)` lies inside a river channel (segments or river mask). */
  isRiverAt(wx: number, wz: number): boolean;
}

export interface WaterCellSample {
  readonly height: number;
  readonly waterLevel: number;
  readonly wet: boolean;
  readonly isRiver: boolean;
  readonly fx: number;
  readonly fz: number;
}

export interface WaterCornerSolution {
  readonly y: number;
  readonly fx: number;
  readonly fz: number;
}

/** Drops below this threshold in continuous river reaches interpolate smoothly without risers. */
export const WATER_DROP_THRESHOLD = 1.5;
/** Minimum clearance above a cell's quantized terrain top so sloped water never clips blocks. */
const WATER_CLEARANCE = 0.25;

const FLOW_DIRECTION_BINS = 16;
const QUAD_EDGES = [
  [0, 1],
  [2, 3],
  [0, 2],
  [1, 3],
] as const;

const flowSpeedFromSlope = (slope: number): number => 1.0 + Math.min(1.8, Math.max(0, slope) * 2.2);

const collectRiverSegments = (product: WorldProduct): RiverSegment[] => {
  const segments: RiverSegment[] = [];
  const minRadius = product.heightfield.cellSize * 2.5;
  for (const river of product.rivers) {
    const maxR = Math.max(river.width * 1.35, minRadius);
    const maxR2 = maxR * maxR;
    for (let i = 0; i < river.points.length - 1; i += 1) {
      const a = river.points[i]!;
      const b = river.points[i + 1]!;
      const dx = b[0] - a[0];
      const dz = b[2] - a[2];
      const lenSq = dx * dx + dz * dz;
      if (lenSq <= 1e-8) continue;
      const len = Math.sqrt(lenSq);
      segments.push({
        ax: a[0],
        az: a[2],
        dx,
        dz,
        lenSq,
        fx: dx / len,
        fz: dz / len,
        slope: Math.max(0, (a[1] - b[1]) / len),
        maxR2,
      });
    }
  }
  return segments;
};

const gridSlopeAt = (
  hf: WorldHeightfield,
  wx: number,
  wz: number,
): readonly [number, number, number] => {
  const half = hf.size * 0.5;
  const n = hf.gridSize;
  const ix = Math.max(1, Math.min(n - 2, Math.round((wx + half) / hf.cellSize)));
  const iz = Math.max(1, Math.min(n - 2, Math.round((wz + half) / hf.cellSize)));
  const dhx = hf.heights[iz * n + (ix + 1)]! - hf.heights[iz * n + (ix - 1)]!;
  const dhz = hf.heights[(iz + 1) * n + ix]! - hf.heights[(iz - 1) * n + ix]!;
  return [dhx, dhz, Math.hypot(dhx, dhz) / (2 * hf.cellSize)];
};

const sampleSegmentFlow = (
  segments: readonly RiverSegment[],
  hf: WorldHeightfield,
  wx: number,
  wz: number,
): readonly [number, number] | null => {
  let [sumFx, sumFz, sumSlope, wSum] = [0, 0, 0, 0];
  for (const seg of segments) {
    const t = clamp01(((wx - seg.ax) * seg.dx + (wz - seg.az) * seg.dz) / seg.lenSq);
    const px = seg.ax + seg.dx * t;
    const pz = seg.az + seg.dz * t;
    const d2 = (wx - px) * (wx - px) + (wz - pz) * (wz - pz);
    if (d2 > seg.maxR2) continue;
    const w = 1 / (d2 + 0.25);
    sumFx += seg.fx * w;
    sumFz += seg.fz * w;
    sumSlope += seg.slope * w;
    wSum += w;
  }
  if (wSum <= 0) return null;
  const len = Math.hypot(sumFx, sumFz);
  if (len <= 1e-6) return null;
  const [, , localSlope] = gridSlopeAt(hf, wx, wz);
  const speed = flowSpeedFromSlope(Math.max(sumSlope / wSum, localSlope * 0.75));
  return [(sumFx / len) * speed, (sumFz / len) * speed];
};

const isRiverMaskAt = (hf: WorldHeightfield, wx: number, wz: number): boolean => {
  const half = hf.size * 0.5;
  const n = hf.gridSize;
  const ix = Math.max(0, Math.min(n - 1, Math.round((wx + half) / hf.cellSize)));
  const iz = Math.max(0, Math.min(n - 1, Math.round((wz + half) / hf.cellSize)));
  return hf.riverMask[iz * n + ix]! >= 0.15;
};

const sampleMaskGradientFlow = (
  hf: WorldHeightfield,
  wx: number,
  wz: number,
): readonly [number, number] => {
  if (!isRiverMaskAt(hf, wx, wz)) return [0, 0];
  const [dhx, dhz, slope] = gridSlopeAt(hf, wx, wz);
  const len = Math.hypot(-dhx, -dhz);
  if (len <= 1e-5) return [0, 0];
  const speed = flowSpeedFromSlope(slope);
  return [(-dhx / len) * speed, (-dhz / len) * speed];
};

/** Builds a fast sampler mapping world `(x, z)` water positions to 2D downstream flow vectors. */
export const createWaterFlowSampler = (product: WorldProduct): WaterFlowSampler => {
  const segments = collectRiverSegments(product);
  const hf = product.heightfield;
  return {
    sampleAt: (wx: number, wz: number): readonly [number, number] =>
      sampleSegmentFlow(segments, hf, wx, wz) ?? sampleMaskGradientFlow(hf, wx, wz),
    isRiverAt: (wx: number, wz: number): boolean =>
      isRiverMaskAt(hf, wx, wz) || sampleSegmentFlow(segments, hf, wx, wz) !== null,
  };
};

/** Quantizes a flow vector (`0` = still, `1..16` = directional heading bin) for greedy merging. */
const quantizeWaterFlowKey = (fx: number, fz: number): number => {
  if (fx * fx + fz * fz <= 1e-6) return 0;
  const angle = Math.atan2(fz, fx);
  const bin = Math.round(((angle + Math.PI) / (2 * Math.PI)) * FLOW_DIRECTION_BINS);
  return (bin % FLOW_DIRECTION_BINS) + 1;
};

const canConnectReach = (a: WaterCellSample, b: WaterCellSample): boolean =>
  a.wet &&
  b.wet &&
  (a.isRiver || b.isRiver) &&
  Math.abs(a.waterLevel - b.waterLevel) < WATER_DROP_THRESHOLD;

const cornerReachMask = (cells: readonly WaterCellSample[], seedIdx: number): number => {
  let mask = 1 << seedIdx;
  for (let pass = 0; pass < 3; pass += 1) {
    for (const [ia, ib] of QUAD_EDGES) {
      if (((mask >> ia) & 1) !== ((mask >> ib) & 1) && canConnectReach(cells[ia]!, cells[ib]!)) {
        mask |= (1 << ia) | (1 << ib);
      }
    }
  }
  return mask;
};

const clampDryRiverCorner = (
  cells: readonly WaterCellSample[],
  y: number,
  minSafe: number,
): number => {
  let minDry = Infinity;
  let hasRiver = false;
  for (const c of cells) {
    if (c.isRiver) hasRiver = true;
    if (!c.wet && c.height < minDry) minDry = c.height;
  }
  if (!hasRiver || minDry >= y) return y;
  return Math.max(minSafe, minDry + WATER_CLEARANCE);
};

/** Solves corner surface height (safe above terrain) and blended flow over the 2x2 reach. */
export const solveCornerReach = (
  cells: readonly WaterCellSample[],
  seedIdx: number,
  smoothRivers: boolean,
): WaterCornerSolution => {
  const seed = cells[seedIdx]!;
  if (!smoothRivers) return { y: seed.waterLevel, fx: seed.fx, fz: seed.fz };
  const mask = cornerReachMask(cells, seedIdx);
  if (mask === 1 << seedIdx) {
    const safeY = Math.max(seed.waterLevel, seed.height + WATER_CLEARANCE);
    return {
      y: clampDryRiverCorner(cells, safeY, seed.height + WATER_CLEARANCE),
      fx: seed.fx,
      fz: seed.fz,
    };
  }
  let [sumY, count, minSafe, sumFx, sumFz, flowCount] = [0, 0, -Infinity, 0, 0, 0];
  for (let k = 0; k < 4; k += 1) {
    if (((mask >> k) & 1) === 0) continue;
    const c = cells[k]!;
    sumY += c.waterLevel;
    count += 1;
    minSafe = Math.max(minSafe, c.height + WATER_CLEARANCE);
    if (c.fx !== 0 || c.fz !== 0) {
      sumFx += c.fx;
      sumFz += c.fz;
      flowCount += 1;
    }
  }
  const avgY = Math.max(sumY / count, minSafe);
  return {
    y: clampDryRiverCorner(cells, avgY, minSafe),
    fx: flowCount > 0 ? sumFx / flowCount : seed.fx,
    fz: flowCount > 0 ? sumFz / flowCount : seed.fz,
  };
};

/** Finite-difference axis slope across optional left/right corner heights. */
export const axisSlope = (
  lo: number | null,
  mid: number,
  hi: number | null,
  step: number,
): number => {
  if (lo !== null && hi !== null) return (hi - lo) / (2 * step);
  if (hi !== null) return (hi - mid) / step;
  return lo !== null ? (mid - lo) / step : 0;
};

/** Returns `n` when aligned with both triangle geometric normals, otherwise `fallback`. */
export const safeQuadNormal = (
  n: readonly [number, number, number],
  fallback: readonly [number, number, number],
  g0: readonly [number, number, number],
  g1: readonly [number, number, number],
): readonly [number, number, number] => {
  const d0 = g0[0] * n[0] + g0[1] * n[1] + g0[2] * n[2];
  const d1 = g1[0] * n[0] + g1[1] * n[1] + g1[2] * n[2];
  return d0 > 1e-6 && d1 > 1e-6 ? n : fallback;
};

const FALL_FLOW_SPEED = 1.8;

/** Pushes a vertical water riser or drop quad with downward flow UV1 and shallow depth. */
export const pushRiserStreams = (
  buf: GreedyMeshBuffers,
  p: readonly [number, number, number, number, number, number, number, number],
  n: readonly [number, number, number],
): void => {
  pushQuadFlat(
    buf,
    p[0],
    p[1],
    p[2],
    p[3],
    p[4],
    p[5],
    p[3],
    p[6],
    p[5],
    p[0],
    p[7],
    p[2],
    n[0],
    n[1],
    n[2],
    0,
    0,
    1,
    0,
    1,
    1,
    0,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
  );
  pushQuadUv1(buf, 0, FALL_FLOW_SPEED);
  pushQuadDepth(buf, 0.55, 0.55, 0.55, 0.55);
};

/** Clips a dry-bank water side riser against the neighbouring terrain top `lo`. */
export const pushClippedDryRiser = (
  buf: GreedyMeshBuffers,
  d: RiserDir,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  lo: number,
  hiA: number,
  hiB: number,
): void => {
  if (hiA <= lo + 1e-5 && hiB <= lo + 1e-5) return;
  let [xA, zA, yHiA, xB, zB, yHiB] = [ax, az, hiA, bx, bz, hiB];
  if (yHiB < lo) {
    const t = (yHiA - lo) / (yHiA - yHiB);
    [xB, zB, yHiB] = [xA + (xB - xA) * t, zA + (zB - zA) * t, lo];
  } else if (yHiA < lo) {
    const t = (yHiB - lo) / (yHiB - yHiA);
    [xA, zA, yHiA] = [xB + (xA - xB) * t, zB + (zA - zB) * t, lo];
  }
  pushRiserStreams(buf, [xA, lo, zA, xB, lo, zB, yHiB, yHiA], [d.dx, 0, d.dz]);
};

const waterfallHitsBridge = (
  wf: WorldProduct['waterfalls'][number],
  bridges: WorldProduct['bridges'],
): boolean => {
  const mx = (wf.top[0] + wf.bottom[0]) * 0.5;
  const mz = (wf.top[2] + wf.bottom[2]) * 0.5;
  return bridges.some((b) => {
    const r = b.span * 0.65 + 2;
    return (
      Math.hypot(mx - b.position[0], mz - b.position[2]) <= r ||
      Math.hypot(wf.top[0] - b.position[0], wf.top[2] - b.position[2]) <= r ||
      Math.hypot(wf.bottom[0] - b.position[0], wf.bottom[2] - b.position[2]) <= r
    );
  });
};

/** Clamps excessive river surges near bridge spans so water flows cleanly under bridge arches. */
export const bridgeWaterCap = (
  bridges: WorldProduct['bridges'],
  wx: number,
  wz: number,
  bedH: number,
  rawLevel: number,
): number => {
  let lvl = rawLevel;
  for (const b of bridges) {
    const r = b.span * 0.65 + 2;
    if (Math.hypot(wx - b.position[0], wz - b.position[2]) > r) continue;
    const cap = Math.min(rawLevel, Math.max(bedH + 0.35, b.position[1] - 0.85));
    const maxDepth = Math.min(cap, bedH + 1.35);
    lvl = Math.min(lvl, bedH < b.position[1] - 0.3 ? maxDepth : Math.min(rawLevel, bedH + 1.35));
  }
  return lvl;
};

/** Returns a capped `waterTops` copy when rivers pass under compiled bridges. */
export const applyBridgeWaterCaps = (
  bridges: WorldProduct['bridges'],
  heights: Float32Array,
  waterTops: Float32Array,
  isRiver: Uint8Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
): Float32Array => {
  if (bridges.length === 0) return waterTops;
  const out = new Float32Array(waterTops);
  for (let z = 0; z < n; z += 1) {
    const wz = originZ + (z + 0.5) * stepM;
    for (let x = 0; x < n; x += 1) {
      const i = z * n + x;
      if (isRiver[i] !== 1 || !isWetColumn(heights[i]!, out[i]!)) continue;
      out[i] = bridgeWaterCap(bridges, originX + (x + 0.5) * stepM, wz, heights[i]!, out[i]!);
    }
  }
  return out;
};

/** Emits vertical waterfall sheets for compiled cliff waterfalls inside the chunk bounds. */
export const emitWaterfallSheets = (
  product: WorldProduct,
  originX: number,
  originZ: number,
  spanM: number,
  buf: GreedyMeshBuffers,
): void => {
  for (const wf of product.waterfalls) {
    if (
      waterfallHitsBridge(wf, product.bridges) ||
      wf.top[0] < originX ||
      wf.top[0] >= originX + spanM ||
      wf.top[2] < originZ ||
      wf.top[2] >= originZ + spanM
    ) {
      continue;
    }
    const perpX = wf.direction[1] * wf.width * 0.5;
    const perpZ = -wf.direction[0] * wf.width * 0.5;
    const [tx, ty, tz] = wf.top;
    const [bx, by, bz] = wf.bottom;
    const nLen = Math.hypot(wf.direction[0], 0.25, wf.direction[1]) || 1;
    pushQuadFlat(
      buf,
      bx - perpX,
      by,
      bz - perpZ,
      bx + perpX,
      by,
      bz + perpZ,
      tx + perpX,
      ty,
      tz + perpZ,
      tx - perpX,
      ty,
      tz - perpZ,
      wf.direction[0] / nLen,
      0.25 / nLen,
      wf.direction[1] / nLen,
      0,
      0,
      1,
      0,
      1,
      1,
      0,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
      1,
    );
    pushQuadUv1(buf, 0, FALL_FLOW_SPEED);
    pushQuadDepth(buf, 0.55, 0.55, 0.55, 0.55);
  }
};

/** Populates per-cell flow vectors, quantized direction keys, and river channel flags. */
export const populateWaterFlowGrid = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  sampler: WaterFlowSampler,
) => {
  const count = n * n;
  const flowKeys = new Int16Array(count);
  const flowX = new Float32Array(count);
  const flowZ = new Float32Array(count);
  const isRiver = new Uint8Array(count);
  for (let z = 0; z < n; z += 1) {
    const wz = originZ + (z + 0.5) * stepM;
    const row = z * n;
    for (let x = 0; x < n; x += 1) {
      const idx = row + x;
      if (!isWetColumn(heights[idx]!, waterTops[idx]!)) continue;
      const wx = originX + (x + 0.5) * stepM;
      const [fx, fz] = sampler.sampleAt(wx, wz);
      flowX[idx] = fx;
      flowZ[idx] = fz;
      flowKeys[idx] = quantizeWaterFlowKey(fx, fz);
      isRiver[idx] = sampler.isRiverAt(wx, wz) ? 1 : 0;
    }
  }
  return { flowKeys, flowX, flowZ, isRiver };
};
