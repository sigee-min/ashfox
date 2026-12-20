import type { WorldGradeMode, WorldRouteKind } from '../../project/world/contract';
import { contourBiasMultiplier } from './corridor';
import { gridWorldCoord } from './noise';
import { isWaterCell } from './walkability';

const SQRT5 = Math.sqrt(5);

export const DIRS_16 = [
  [-1, 0, 1],
  [1, 0, 1],
  [0, -1, 1],
  [0, 1, 1],
  [-1, -1, Math.SQRT2],
  [1, -1, Math.SQRT2],
  [-1, 1, Math.SQRT2],
  [1, 1, Math.SQRT2],
  [-2, -1, SQRT5],
  [-2, 1, SQRT5],
  [2, -1, SQRT5],
  [2, 1, SQRT5],
  [-1, -2, SQRT5],
  [1, -2, SQRT5],
  [-1, 2, SQRT5],
  [1, 2, SQRT5],
] as const;

export interface AStarCostOpts {
  readonly routeKind?: WorldRouteKind;
  readonly contourBias?: number;
  readonly gradeMode?: WorldGradeMode;
  readonly maxSlope: number;
  readonly softSlopeCap: number;
  readonly seaLevel: number;
  readonly heights: Float32Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly repelled: (index: number) => boolean;
  readonly selfAvoid: ReadonlySet<number>;
  readonly bridgeEdge: ((x: number, z: number) => boolean) | null;
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
}

/** Checks that a 16-neighbor knight step does not clip through blocked building corners. */
export const isKnightStepClear = (
  cx: number,
  cz: number,
  dx: number,
  dz: number,
  gridSize: number,
  blocked: (index: number) => boolean,
): boolean => {
  if (Math.abs(dx) + Math.abs(dz) !== 3) return true;
  const sx = Math.abs(dx) === 2 ? Math.sign(dx) : 0;
  const sz = Math.abs(dz) === 2 ? Math.sign(dz) : 0;
  const midA = (cz + sz) * gridSize + (cx + sx);
  const midB = (cz + Math.sign(dz)) * gridSize + (cx + Math.sign(dx));
  return !blocked(midA) && !blocked(midB);
};

const channelTangentAt = (
  riverMask: Float32Array,
  gridSize: number,
  idx: number,
): readonly [number, number] | null => {
  const x = idx % gridSize;
  const z = (idx - x) / gridSize;
  if (x <= 0 || x + 1 >= gridSize || z <= 0 || z + 1 >= gridSize) return null;
  const gx = riverMask[idx + 1]! - riverMask[idx - 1]!;
  const gz = riverMask[idx + gridSize]! - riverMask[idx - gridSize]!;
  const len = Math.hypot(gx, gz);
  if (len < 1e-4) return null;
  return [-gz / len, gx / len];
};

const channelCrossingMultiplier = (
  opts: AStarCostOpts,
  cur: number,
  next: number,
  dx: number,
  dz: number,
  step: number,
): number => {
  if (opts.riverMask[cur]! < 0.08 && opts.riverMask[next]! < 0.08) return 1;
  const tang =
    channelTangentAt(opts.riverMask, opts.gridSize, next) ??
    channelTangentAt(opts.riverMask, opts.gridSize, cur);
  if (!tang) return 1;
  const cosPar = Math.abs((dx * tang[0] + dz * tang[1]) / step);
  if (cosPar > 0.35) return 2.2 + cosPar * 8.0;
  if (cosPar <= 0.25) return 0.65;
  return 1;
};

const computeSlopeMultiplier = (slope: number, softCap: number, maxSlope: number): number => {
  if (slope > 0.65) return 450 + (slope - 0.65) * 900;
  if (slope > maxSlope) return 14 + (slope - maxSlope) * 160;
  if (slope > softCap) {
    const u = (slope - softCap) / Math.max(0.02, maxSlope - softCap);
    return 1 + u * u * 12;
  }
  return 1 + (slope / Math.max(0.05, softCap)) * 1.2;
};

const isOnAnyBridge = (opts: AStarCostOpts, next: number): boolean => {
  if (!opts.bridgeEdge) return false;
  const nx = next % opts.gridSize;
  const nz = (next - nx) / opts.gridSize;
  const wx = gridWorldCoord(nx, opts.gridSize, opts.size);
  const wz = gridWorldCoord(nz, opts.gridSize, opts.size);
  return opts.bridgeEdge(wx, wz);
};

const edgeWaterPenalty = (opts: AStarCostOpts, next: number): number => {
  if (opts.riverMask[next]! > 0.2) return 28;
  return isWaterCell(opts.heights, opts.waterLevel, opts.seaLevel, next) ? 4000 : 1;
};

/** Evaluates 16-neighbor anisotropic edge cost with nonlinear slope barrier, POI repulsion, and orthogonal crossing bias. */
export const computeAStarEdgeCost = (
  opts: AStarCostOpts,
  cur: number,
  next: number,
  dx: number,
  dz: number,
  step: number,
): number => {
  const distM = step * opts.cellSize;
  if (opts.routeKind === 'ferry') {
    return distM * (opts.heights[next]! > opts.seaLevel + 2.5 ? 12 : 1);
  }
  const onBridge = isOnAnyBridge(opts, next);
  const absDeltaH = Math.abs(opts.heights[next]! - opts.heights[cur]!);
  const slope = absDeltaH / distM;
  const slopePen = onBridge ? 1 : computeSlopeMultiplier(slope, opts.softSlopeCap, opts.maxSlope);
  const contourPen =
    onBridge || !opts.contourBias ? 1 : contourBiasMultiplier(opts.contourBias, absDeltaH, distM);
  const waterPen = onBridge ? 1 : edgeWaterPenalty(opts, next);
  const crossMul = onBridge ? 1 : channelCrossingMultiplier(opts, cur, next, dx, dz, step);
  const repulse = opts.repelled(next) ? 45 : 0;
  const selfPen = !onBridge && opts.selfAvoid.has(next) ? 250 : 0;
  return distM * slopePen * contourPen * waterPen * crossMul + repulse + selfPen;
};
