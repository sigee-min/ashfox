import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldHeightfield, WorldProduct } from '../../../../compiler/world/contract';
import {
  pushQuadCascade,
  pushQuadDepth,
  pushQuadFlat,
  type GreedyMeshBuffers,
} from './worldBuffer';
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

interface WaterCornerSolution {
  readonly y: number;
  readonly fx: number;
  readonly fz: number;
}

/** Gentle river drops below 0.6m interpolate smoothly; >= 0.6m unify into flush fluid-fall cascades. */
export const WATER_DROP_THRESHOLD = 0.6;
/** Unified drop threshold >= 0.6m emitting watertight bevel + flush fluid-fall manifolds. */
export const CASCADE_MIN_DROP_M = 0.6;
const WATER_UV_METRES = 8;
/** Minimum clearance above a cell's quantized terrain top so sloped water never clips blocks. */
const WATER_CLEARANCE = 0.25;

const QUAD_EDGES = [
  [0, 1],
  [2, 3],
  [0, 2],
  [1, 3],
] as const;

const flowSpeedFromSlope = (slope: number, isCascade = false): number =>
  isCascade
    ? 1.85 + Math.min(0.75, Math.max(0, slope) * 1.4)
    : 0.95 + Math.min(0.42, Math.max(0, slope) * 1.1);

const collectRiverSegments = (product: WorldProduct): RiverSegment[] => {
  const segments: RiverSegment[] = [];
  const minRadius = product.heightfield.cellSize * 2.5;
  for (const river of product.rivers) {
    const maxR = Math.max(river.width * 1.35, minRadius);
    const maxR2 = maxR * maxR;
    for (let i = 0; i < river.points.length - 1; i += 1) {
      const [a, b] = [river.points[i]!, river.points[i + 1]!];
      const [dx, dz] = [b[0] - a[0], b[2] - a[2]];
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
    const d2 = (wx - (seg.ax + seg.dx * t)) ** 2 + (wz - (seg.az + seg.dz * t)) ** 2;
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

const DIAG_EDGES = [
  [0, 3, 1, 2],
  [1, 2, 0, 3],
] as const;

const edgeReachable = (a: WaterCellSample, b: WaterCellSample, smooth: boolean): boolean =>
  a.wet &&
  b.wet &&
  (smooth
    ? Math.abs(a.waterLevel - b.waterLevel) < WATER_DROP_THRESHOLD
    : a.waterLevel === b.waterLevel);

const diagSharesVertex = (
  c: readonly WaterCellSample[],
  [ia, ib, o1, o2]: readonly [number, number, number, number],
  smooth: boolean,
): boolean => {
  const [a, b, c1, c2] = [c[ia]!, c[ib]!, c[o1]!, c[o2]!];
  if (!edgeReachable(a, b, smooth)) return false;
  const refY = Math.min(a.waterLevel, b.waterLevel) - 0.05;
  return (
    !smooth ||
    (!a.isRiver && !b.isRiver) ||
    c1.wet ||
    c2.wet ||
    c1.height < refY ||
    c2.height < refY
  );
};

const sortedReachEdges = (
  cells: readonly WaterCellSample[],
  smooth: boolean,
): (readonly [number, number])[] => {
  const diff = ([a, b]: readonly [number, number]): number =>
    Math.abs(cells[a]!.waterLevel - cells[b]!.waterLevel);
  const ortho = QUAD_EDGES.filter(([a, b]) => edgeReachable(cells[a]!, cells[b]!, smooth)).sort(
    (a, b) => diff(a) - diff(b),
  );
  const diag = DIAG_EDGES.filter((d) => diagSharesVertex(cells, d, smooth)).map(
    ([a, b]) => [a, b] as const,
  );
  return [...ortho, ...diag.sort((a, b) => diff(a) - diff(b))];
};

/** Computes the 4-bit connected equivalence class around a corner for `seedIdx`. */
export const cornerReachMask = (
  cells: readonly WaterCellSample[],
  seedIdx: number,
  smoothRivers: boolean,
): number => {
  if (!cells[seedIdx]!.wet) return 1 << seedIdx;
  const owner = [0, 1, 2, 3];
  const mask = [1, 2, 4, 8];
  const minW = cells.map((c) => c.waterLevel);
  const maxW = cells.map((c) => c.waterLevel);
  for (const [ia, ib] of sortedReachEdges(cells, smoothRivers)) {
    const [ra, rb] = [owner[ia]!, owner[ib]!];
    if (ra === rb) continue;
    const [lo, hi] = [Math.min(minW[ra]!, minW[rb]!), Math.max(maxW[ra]!, maxW[rb]!)];
    if (smoothRivers ? hi - lo >= WATER_DROP_THRESHOLD : lo !== hi) continue;
    mask[ra]! |= mask[rb]!;
    minW[ra] = lo;
    maxW[ra] = hi;
    for (let k = 0; k < 4; k += 1) if (owner[k] === rb) owner[k] = ra;
  }
  return mask[owner[seedIdx]!]!;
};

/** Solves corner surface height (safe above terrain) and blended flow purely from `mask`. */
export const solveCornerMask = (
  cells: readonly WaterCellSample[],
  mask: number,
  smoothRivers: boolean,
): WaterCornerSolution => {
  let [sumY, count, minSafe, sumFx, sumFz, flowCount] = [0, 0, -Infinity, 0, 0, 0];
  for (let k = 0; k < 4; k += 1) {
    if (((mask >> k) & 1) === 0) continue;
    const c = cells[k]!;
    sumY += c.waterLevel;
    count += 1;
    if (smoothRivers && c.isRiver) minSafe = Math.max(minSafe, c.height + WATER_CLEARANCE);
    if (c.fx !== 0 || c.fz !== 0) {
      sumFx += c.fx;
      sumFz += c.fz;
      flowCount += 1;
    }
  }
  const avgY = count > 0 ? sumY / count : 0;
  return {
    y: smoothRivers ? Math.max(avgY, minSafe) : avgY,
    fx: flowCount > 0 ? sumFx / flowCount : 0,
    fz: flowCount > 0 ? sumFz / flowCount : 0,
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

const FALL_FLOW_SPEED = 1.8;

export interface RiserCornerAttrs {
  readonly depth: number;
  readonly fx: number;
  readonly fz: number;
  readonly crest: number;
}

const DRY_RISER_BASE: RiserCornerAttrs = { depth: 0, fx: 0, fz: FALL_FLOW_SPEED, crest: 0 };

/** Pushes a vertical water step or dry-bank riser quad matching top/bottom corner wave attrs. */
export const pushWaterRiserQuad = (
  buf: GreedyMeshBuffers,
  p: readonly [number, number, number, number, number, number, number, number],
  n: readonly [number, number, number],
  botA: RiserCornerAttrs,
  botB: RiserCornerAttrs,
  topA: RiserCornerAttrs,
  topB: RiserCornerAttrs,
): void => {
  const spanM = Math.hypot(p[3] - p[0], p[5] - p[2]) / WATER_UV_METRES;
  const vLoA = (p[7] - p[1]) / WATER_UV_METRES;
  const vLoB = (p[6] - p[4]) / WATER_UV_METRES;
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
    vLoA,
    spanM,
    vLoB,
    spanM,
    0,
    0,
    0,
    1,
    1,
    1,
    1,
    1,
    1,
    1,
  );
  buf.uv1?.push(botA.fx, botA.fz, botB.fx, botB.fz, topB.fx, topB.fz, topA.fx, topA.fz);
  pushQuadDepth(buf, botA.depth, botB.depth, topB.depth, topA.depth);
  pushQuadCascade(
    buf,
    [botA.crest, 0, 0],
    [botB.crest, 0, 0],
    [topB.crest, 0, 0],
    [topA.crest, 0, 0],
  );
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
  topA: RiserCornerAttrs,
  topB: RiserCornerAttrs,
): void => {
  if (hiA <= lo + 1e-5 && hiB <= lo + 1e-5) return;
  let [xA, zA, yHiA, xB, zB, yHiB] = [ax, az, hiA, bx, bz, hiB];
  let [endA, endB] = [topA, topB];
  if (yHiB < lo) {
    const t = (yHiA - lo) / (yHiA - yHiB);
    [xB, zB, yHiB, endB] = [xA + (xB - xA) * t, zA + (zB - zA) * t, lo, DRY_RISER_BASE];
  } else if (yHiA < lo) {
    const t = (yHiB - lo) / (yHiB - yHiA);
    [xA, zA, yHiA, endA] = [xB + (xA - xB) * t, zB + (zA - zB) * t, lo, DRY_RISER_BASE];
  }
  pushWaterRiserQuad(
    buf,
    [xA, lo, zA, xB, lo, zB, yHiB, yHiA],
    [d.dx, 0, d.dz],
    DRY_RISER_BASE,
    DRY_RISER_BASE,
    endA,
    endB,
  );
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

const CASCADE_DROP_FOAM_M = 0.6;

const isDropAdjacent = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  x: number,
  z: number,
  wl: number,
): boolean => {
  for (const [dx, dz] of [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ] as const) {
    const [nx, nz] = [x + dx, z + dz];
    if (nx < 0 || nz < 0 || nx >= n || nz >= n) continue;
    const ni = nz * n + nx;
    const nw = waterTops[ni]!;
    if (isWetColumn(heights[ni]!, nw) && Math.abs(wl - nw) >= CASCADE_DROP_FOAM_M) return true;
  }
  return false;
};

const boostCascadeFlow = (
  fx: number,
  fz: number,
  wx: number,
  wz: number,
  waterfalls: WorldProduct['waterfalls'],
  dropNear: boolean,
): readonly [number, number] => {
  const nearFall = waterfalls.some(
    (wf) =>
      wf.drop > CASCADE_DROP_FOAM_M &&
      Math.hypot(wx - wf.bottom[0], wz - wf.bottom[2]) <= wf.width + 1.5,
  );
  if (!nearFall && !dropNear) return [fx, fz];
  const mag = Math.hypot(fx, fz);
  if (mag <= 1e-4) return [fx, fz];
  const boost = flowSpeedFromSlope(1.0, true) / mag;
  return [fx * boost, fz * boost];
};

/** Populates per-cell flow vectors and river channel flags. */
export const populateWaterFlowGrid = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  sampler: WaterFlowSampler,
  waterfalls: WorldProduct['waterfalls'] = [],
) => {
  const count = n * n;
  const flowX = new Float32Array(count);
  const flowZ = new Float32Array(count);
  const isRiver = new Uint8Array(count);
  for (let z = 0; z < n; z += 1) {
    const wz = originZ + (z + 0.5) * stepM;
    const row = z * n;
    for (let x = 0; x < n; x += 1) {
      const idx = row + x;
      const wl = waterTops[idx]!;
      if (!isWetColumn(heights[idx]!, wl)) continue;
      const wx = originX + (x + 0.5) * stepM;
      let [fx, fz] = sampler.sampleAt(wx, wz);
      const river = sampler.isRiverAt(wx, wz);
      const nearDrop = river && isDropAdjacent(heights, waterTops, n, x, z, wl);
      if (river) [fx, fz] = boostCascadeFlow(fx, fz, wx, wz, waterfalls, nearDrop);
      flowX[idx] = fx;
      flowZ[idx] = fz;
      isRiver[idx] = river ? 1 : 0;
    }
  }
  return { flowX, flowZ, isRiver };
};
