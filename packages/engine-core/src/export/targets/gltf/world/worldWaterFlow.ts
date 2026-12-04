import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldHeightfield, WorldProduct } from '../../../../compiler/world/contract';

interface RiverSegment {
  readonly ax: number;
  readonly az: number;
  readonly dx: number;
  readonly dz: number;
  readonly lenSq: number;
  readonly fx: number;
  readonly fz: number;
  readonly maxR2: number;
}

interface WaterFlowSampler {
  /** Returns `[0, 0]` for still water or unit downstream XZ flow `(fx, fz)`. */
  sampleAt(wx: number, wz: number): readonly [number, number];
}

const FLOW_DIRECTION_BINS = 16;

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
        maxR2,
      });
    }
  }
  return segments;
};

const sampleSegmentFlow = (
  segments: readonly RiverSegment[],
  wx: number,
  wz: number,
): readonly [number, number] | null => {
  let best: RiverSegment | null = null;
  let bestDist2 = Infinity;
  for (const seg of segments) {
    const t = clamp01(((wx - seg.ax) * seg.dx + (wz - seg.az) * seg.dz) / seg.lenSq);
    const px = seg.ax + seg.dx * t;
    const pz = seg.az + seg.dz * t;
    const d2 = (wx - px) * (wx - px) + (wz - pz) * (wz - pz);
    if (d2 <= seg.maxR2 && d2 < bestDist2) {
      bestDist2 = d2;
      best = seg;
    }
  }
  return best ? [best.fx, best.fz] : null;
};

const sampleMaskGradientFlow = (
  hf: WorldHeightfield,
  wx: number,
  wz: number,
): readonly [number, number] => {
  const half = hf.size * 0.5;
  const n = hf.gridSize;
  const ix = Math.max(1, Math.min(n - 2, Math.round((wx + half) / hf.cellSize)));
  const iz = Math.max(1, Math.min(n - 2, Math.round((wz + half) / hf.cellSize)));
  if (hf.riverMask[iz * n + ix]! < 0.15) return [0, 0];
  const dhx = hf.heights[iz * n + (ix + 1)]! - hf.heights[iz * n + (ix - 1)]!;
  const dhz = hf.heights[(iz + 1) * n + ix]! - hf.heights[(iz - 1) * n + ix]!;
  const len = Math.hypot(-dhx, -dhz);
  if (len <= 1e-5) return [0, 0];
  return [-dhx / len, -dhz / len];
};

/** Builds a fast sampler mapping world `(x, z)` water positions to 2D downstream flow vectors. */
export const createWaterFlowSampler = (product: WorldProduct): WaterFlowSampler => {
  const segments = collectRiverSegments(product);
  const hf = product.heightfield;
  return {
    sampleAt: (wx: number, wz: number): readonly [number, number] =>
      sampleSegmentFlow(segments, wx, wz) ?? sampleMaskGradientFlow(hf, wx, wz),
  };
};

/** Quantizes a flow vector (`0` = still, `1..16` = directional heading bin) for greedy merging. */
export const quantizeWaterFlowKey = (fx: number, fz: number): number => {
  if (fx * fx + fz * fz <= 1e-6) return 0;
  const angle = Math.atan2(fz, fx);
  const bin = Math.round(((angle + Math.PI) / (2 * Math.PI)) * FLOW_DIRECTION_BINS);
  return (bin % FLOW_DIRECTION_BINS) + 1;
};
