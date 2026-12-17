import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldHeightfield, WorldProduct } from '../../../../compiler/world/contract';
import { WorldSpatialBins } from '../../../../compiler/world/spatialBins';
import { isWetColumn } from './worldColumns';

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

interface PlungePool {
  readonly x: number;
  readonly z: number;
  readonly radius: number;
}

interface WaterFlowSample {
  /** Downstream XZ flow scaled by slope speed; `(0, 0)` in still water. */
  readonly fx: number;
  readonly fz: number;
  /** True inside a river channel (segments or river mask). */
  readonly isRiver: boolean;
}

export interface WaterFlowField {
  /** Resolves flow and river membership from one lookup of the tile that holds `(wx, wz)`. */
  sampleAt(wx: number, wz: number): WaterFlowSample;
  /** True when `(wx, wz)` lies inside the plunge pool of a foaming waterfall. */
  isPlungePoolAt(wx: number, wz: number): boolean;
}

const CASCADE_DROP_FOAM_M = 0.6;
const FLOW_TILE_M = 16;
/** Widens indexed bounds so rounding in the exact radius tests never drops a tile-edge hit. */
const FLOW_BOUNDS_SLACK_M = 1e-3;
const STILL_WATER: WaterFlowSample = { fx: 0, fz: 0, isRiver: false };
const FLOW_FIELDS = new WeakMap<WorldProduct, WaterFlowField>();

const flowSpeedFromSlope = (slope: number, isCascade = false): number =>
  isCascade
    ? 1.85 + Math.min(0.75, Math.max(0, slope) * 1.4)
    : 0.95 + Math.min(0.42, Math.max(0, slope) * 1.1);

const indexRiverSegments = (product: WorldProduct): WorldSpatialBins<RiverSegment> => {
  const index = new WorldSpatialBins<RiverSegment>(FLOW_TILE_M);
  const minRadius = product.heightfield.cellSize * 2.5;
  for (const river of product.rivers) {
    const maxR = Math.max(river.width * 1.35, minRadius);
    const maxR2 = maxR * maxR;
    const pad = maxR + FLOW_BOUNDS_SLACK_M;
    for (let i = 0; i < river.points.length - 1; i += 1) {
      const [a, b] = [river.points[i]!, river.points[i + 1]!];
      const [dx, dz] = [b[0] - a[0], b[2] - a[2]];
      const lenSq = dx * dx + dz * dz;
      if (lenSq <= 1e-8) continue;
      const len = Math.sqrt(lenSq);
      index.add(
        {
          minX: Math.min(a[0], b[0]) - pad,
          maxX: Math.max(a[0], b[0]) + pad,
          minZ: Math.min(a[2], b[2]) - pad,
          maxZ: Math.max(a[2], b[2]) + pad,
        },
        {
          ax: a[0],
          az: a[2],
          dx,
          dz,
          lenSq,
          fx: dx / len,
          fz: dz / len,
          slope: Math.max(0, (a[1] - b[1]) / len),
          maxR2,
        },
      );
    }
  }
  return index;
};

const indexPlungePools = (product: WorldProduct): WorldSpatialBins<PlungePool> => {
  const index = new WorldSpatialBins<PlungePool>(FLOW_TILE_M);
  for (const { drop, width, bottom } of product.waterfalls) {
    if (drop <= CASCADE_DROP_FOAM_M) continue;
    const [x, , z] = bottom;
    const radius = width + 1.5;
    const pad = radius + FLOW_BOUNDS_SLACK_M;
    index.add({ minX: x - pad, maxX: x + pad, minZ: z - pad, maxZ: z + pad }, { x, z, radius });
  }
  return index;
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
  segments: WorldSpatialBins<RiverSegment>,
  hf: WorldHeightfield,
  wx: number,
  wz: number,
): WaterFlowSample | null => {
  const local = segments.at(wx, wz);
  if (!local) return null;
  let [sumFx, sumFz, sumSlope, wSum] = [0, 0, 0, 0];
  // Bins keep insertion order, so the floating-point sums are independent of the tiling.
  for (const { value: seg } of local) {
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
  return { fx: (sumFx / len) * speed, fz: (sumFz / len) * speed, isRiver: true };
};

const isRiverMaskAt = (hf: WorldHeightfield, wx: number, wz: number): boolean => {
  const half = hf.size * 0.5;
  const n = hf.gridSize;
  const ix = Math.max(0, Math.min(n - 1, Math.round((wx + half) / hf.cellSize)));
  const iz = Math.max(0, Math.min(n - 1, Math.round((wz + half) / hf.cellSize)));
  return hf.riverMask[iz * n + ix]! >= 0.15;
};

const sampleMaskGradientFlow = (hf: WorldHeightfield, wx: number, wz: number): WaterFlowSample => {
  if (!isRiverMaskAt(hf, wx, wz)) return STILL_WATER;
  const [dhx, dhz, slope] = gridSlopeAt(hf, wx, wz);
  const len = Math.hypot(-dhx, -dhz);
  if (len <= 1e-5) return { fx: 0, fz: 0, isRiver: true };
  const speed = flowSpeedFromSlope(slope);
  return { fx: (-dhx / len) * speed, fz: (-dhz / len) * speed, isRiver: true };
};

/** Returns the product's water flow field, indexing its rivers and waterfalls once per product. */
export const worldWaterFlowField = (product: WorldProduct): WaterFlowField => {
  const cached = FLOW_FIELDS.get(product);
  if (cached) return cached;
  const hf = product.heightfield;
  const segments = indexRiverSegments(product);
  const pools = indexPlungePools(product);
  const field: WaterFlowField = {
    sampleAt: (wx, wz) =>
      sampleSegmentFlow(segments, hf, wx, wz) ?? sampleMaskGradientFlow(hf, wx, wz),
    isPlungePoolAt: (wx, wz) =>
      pools
        .at(wx, wz)
        ?.some(({ value: pool }) => Math.hypot(wx - pool.x, wz - pool.z) <= pool.radius) ?? false,
  };
  FLOW_FIELDS.set(product, field);
  return field;
};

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

const boostCascadeFlow = (flow: WaterFlowSample): WaterFlowSample => {
  const mag = Math.hypot(flow.fx, flow.fz);
  if (mag <= 1e-4) return flow;
  const boost = flowSpeedFromSlope(1.0, true) / mag;
  return { ...flow, fx: flow.fx * boost, fz: flow.fz * boost };
};

/** Populates per-cell flow vectors and river channel flags. */
export const populateWaterFlowGrid = (
  heights: Float32Array,
  waterTops: Float32Array,
  n: number,
  originX: number,
  originZ: number,
  stepM: number,
  field: WaterFlowField,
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
      const flow = field.sampleAt(wx, wz);
      if (!flow.isRiver) continue;
      const cascades =
        isDropAdjacent(heights, waterTops, n, x, z, wl) || field.isPlungePoolAt(wx, wz);
      const { fx, fz } = cascades ? boostCascadeFlow(flow) : flow;
      flowX[idx] = fx;
      flowZ[idx] = fz;
      isRiver[idx] = 1;
    }
  }
  return { flowX, flowZ, isRiver };
};
