import { propagateLakeComponentCaps } from './hydroLakes';
import type { WorldTerrainEdge } from '../../project/world/contract';

export interface RiverStep {
  readonly cx: number;
  readonly cz: number;
  readonly idx: number;
  readonly wx: number;
  readonly wz: number;
  readonly radiusM: number;
  readonly carveDepth: number;
  readonly bankCap: number;
  readonly preH: number;
}

interface RiverPoolContext {
  readonly preCarveHeights: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly lakeMask: Uint8Array;
  readonly oceanMask: Uint8Array;
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly riverMask: Float32Array;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly seaLevel: number;
  readonly edge: WorldTerrainEdge;
}

export const FLUSH_OFFSET = 0.88;

const snapFlushPool = (level: number): number =>
  Math.floor(level - FLUSH_OFFSET + 1e-4) + FLUSH_OFFSET;

/** Computes minimum bank ceiling across neighboring uncarved rim cells for one river step. */
export const measureStepBankCap = (
  ctx: RiverPoolContext,
  cx: number,
  cz: number,
  maxDist: number,
): number => {
  const radCells = Math.max(1, Math.ceil(maxDist / ctx.cellSize)) + 1;
  const [minZ, maxZ] = [Math.max(1, cz - radCells), Math.min(ctx.gridSize - 2, cz + radCells)];
  const [minX, maxX] = [Math.max(1, cx - radCells), Math.min(ctx.gridSize - 2, cx + radCells)];
  let minCap = Infinity;
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const [dz, rowBase] = [nz - cz, nz * ctx.gridSize];
    for (let nx = minX; nx <= maxX; nx += 1) {
      const distM = Math.hypot(nx - cx, dz) * ctx.cellSize;
      if (distM <= maxDist || distM > maxDist + ctx.cellSize * 1.35) continue;
      const ni = rowBase + nx;
      if (ctx.lockedPads[ni] || ctx.lakeMask[ni] || ctx.oceanMask[ni]) continue;
      const cap = Math.round(ctx.preCarveHeights[ni]!) - 0.12;
      if (cap < minCap) minCap = cap;
    }
  }
  return minCap;
};

/** Constructs a monotonic Pool-and-Drop longitudinal profile with plunge pools at cascade drops (>0.6m). */
export const buildPoolAndDropProfile = (
  steps: readonly RiverStep[],
  ctx: RiverPoolContext,
): { readonly pools: readonly number[]; readonly plunges: readonly boolean[] } => {
  const minPool = ctx.edge === 'ocean' ? ctx.seaLevel + FLUSH_OFFSET : -1e6;
  const pools: number[] = [];
  const plunges: boolean[] = [];
  if (steps.length === 0) return { pools, plunges };
  const targetLevel = (s: RiverStep) => {
    const desired = snapFlushPool(s.preH - Math.min(0.85, 0.25 + s.carveDepth * 0.16) + 0.35);
    return Math.max(minPool, Math.min(snapFlushPool(s.bankCap), desired));
  };
  let curPool = targetLevel(steps[0]!);
  for (let k = 0; k < steps.length; k += 1) {
    const s = steps[k]!;
    const target = targetLevel(s);
    let isPlunge = false;
    if (target <= curPool - 0.95 || curPool > s.bankCap + 0.05) {
      const nextPool = Math.max(minPool, Math.min(curPool, target));
      if (curPool - nextPool > 0.6) isPlunge = true;
      curPool = nextPool;
    }
    pools.push(curPool);
    plunges.push(isPlunge);
  }
  return { pools, plunges };
};

const minDryBankCap = (idx: number, ctx: RiverPoolContext): number => {
  const { heights, waterLevel, riverMask, lakeMask, oceanMask, gridSize } = ctx;
  const x = idx % gridSize;
  const z = (idx - x) / gridSize;
  let cap = Infinity;
  const check = (ni: number) => {
    const dry = !lakeMask[ni] && !oceanMask[ni] && riverMask[ni]! < 0.22;
    if (dry && waterLevel[ni]! <= Math.round(heights[ni]!) + 0.05) {
      cap = Math.min(cap, Math.round(heights[ni]!) - 0.12);
    }
  };
  for (const d of [-1, 1]) {
    if (x + d >= 0 && x + d < gridSize) check(idx + d);
    if (z + d >= 0 && z + d < gridSize) check(idx + d * gridSize);
  }
  return cap;
};

const relaxCellCap = (
  caps: Float32Array,
  i: number,
  gridSize: number,
  inRegion: (i: number) => boolean,
  canShare: (a: number, b: number) => boolean,
): void => {
  const x = i % gridSize;
  const z = (i - x) / gridSize;
  const pull = (ni: number) => {
    if (inRegion(ni) && canShare(i, ni)) caps[i] = Math.min(caps[i]!, caps[ni]!);
  };
  if (x > 0) pull(i - 1);
  if (x + 1 < gridSize) pull(i + 1);
  if (z > 0) pull(i - gridSize);
  if (z + 1 < gridSize) pull(i + gridSize);
};

const relaxRegionCaps = (
  caps: Float32Array,
  gridSize: number,
  passes: number,
  inRegion: (i: number) => boolean,
  canShare: (a: number, b: number) => boolean,
): void => {
  for (let pass = 0; pass < passes; pass += 1) {
    for (let i = 0; i < caps.length; i += 1) {
      if (inRegion(i)) relaxCellCap(caps, i, gridSize, inRegion, canShare);
    }
  }
};

export const containWaterRegion = (
  ctx: RiverPoolContext,
  passes: number,
  inRegion: (i: number) => boolean,
  canShare: (a: number, b: number) => boolean,
  propagateComponents = false,
): void => {
  const { heights, waterLevel, lockedPads, gridSize } = ctx;
  const count = heights.length;
  const caps = new Float32Array(count).fill(Infinity);
  for (let i = 0; i < count; i += 1) {
    if (inRegion(i) && !lockedPads[i]) caps[i] = minDryBankCap(i, ctx);
  }
  if (propagateComponents) propagateLakeComponentCaps(caps, ctx.lakeMask, lockedPads, gridSize);
  else relaxRegionCaps(caps, gridSize, passes, inRegion, canShare);
  for (let i = 0; i < count; i += 1) {
    if (!inRegion(i) || lockedPads[i]) continue;
    if (caps[i]! < Infinity && waterLevel[i]! > caps[i]!) waterLevel[i] = snapFlushPool(caps[i]!);
    if (waterLevel[i]! <= Math.round(heights[i]!) + 0.05) {
      heights[i] = Math.min(heights[i]!, waterLevel[i]! - FLUSH_OFFSET);
    }
  }
};
