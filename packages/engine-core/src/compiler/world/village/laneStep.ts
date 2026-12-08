import { clampAboveNeighborWater, type VillageTerrainEnv } from './contract';

/** Diagonals count: a lane that turns steps from one voxel column straight to the one beyond. */
const STEP_DIRS = [
  [-1, 0],
  [1, 0],
  [0, -1],
  [0, 1],
  [-1, -1],
  [1, -1],
  [-1, 1],
  [1, 1],
] as const;

const isLockedOrWet = (
  env: Pick<VillageTerrainEnv, 'heights' | 'riverMask' | 'waterLevel' | 'seaLevel'>,
  idx: number,
  mask: Uint8Array,
): boolean =>
  env.riverMask[idx]! > 0.25 ||
  env.heights[idx]! <= env.seaLevel ||
  env.waterLevel[idx]! >= env.heights[idx]! + 0.05 ||
  Boolean(mask[idx]);

const visitBoundNeighbors = (
  idx: number,
  gridSize: number,
  inSet: ReadonlySet<number>,
  fixed: ReadonlyMap<number, number>,
  minF: Map<number, number>,
  maxF: Map<number, number>,
  queue: number[],
): void => {
  const gx = idx % gridSize;
  const gz = (idx - gx) / gridSize;
  const lo = minF.get(idx)! - 1;
  const hi = maxF.get(idx)! + 1;
  for (const [dx, dz] of STEP_DIRS) {
    const [nx, nz] = [gx + dx, gz + dz];
    if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
    const nIdx = nz * gridSize + nx;
    if (!inSet.has(nIdx) || fixed.has(nIdx)) continue;
    const prevLo = minF.get(nIdx) ?? -Infinity;
    const prevHi = maxF.get(nIdx) ?? Infinity;
    if (lo <= prevLo && hi >= prevHi) continue;
    minF.set(nIdx, Math.max(prevLo, lo));
    maxF.set(nIdx, Math.min(prevHi, hi));
    queue.push(nIdx);
  }
};

const bfsFixedBounds = (
  ordered: readonly number[],
  inSet: ReadonlySet<number>,
  fixed: ReadonlyMap<number, number>,
  gridSize: number,
): {
  readonly minF: Map<number, number>;
  readonly maxF: Map<number, number>;
} => {
  const minF = new Map<number, number>();
  const maxF = new Map<number, number>();
  const queue: number[] = [];
  for (const [idx, y] of fixed) {
    minF.set(idx, y);
    maxF.set(idx, y);
    queue.push(idx);
  }
  for (let head = 0; head < queue.length; head += 1) {
    visitBoundNeighbors(queue[head]!, gridSize, inSet, fixed, minF, maxF, queue);
  }
  for (const idx of ordered) {
    if (!minF.has(idx)) {
      minF.set(idx, -Infinity);
      maxF.set(idx, Infinity);
    }
  }
  return { minF, maxF };
};

const visitLipschitzNeighbors = (
  idx: number,
  gridSize: number,
  inSet: ReadonlySet<number>,
  fixed: ReadonlyMap<number, number>,
  vals: Map<number, number>,
  upper: boolean,
  queue: number[],
  inQ: Set<number>,
): void => {
  const gx = idx % gridSize;
  const gz = (idx - gx) / gridSize;
  const limit = upper ? vals.get(idx)! + 1 : vals.get(idx)! - 1;
  for (const [dx, dz] of STEP_DIRS) {
    const [nx, nz] = [gx + dx, gz + dz];
    if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
    const nIdx = nz * gridSize + nx;
    if (!inSet.has(nIdx) || fixed.has(nIdx)) continue;
    const cur = vals.get(nIdx)!;
    if (upper ? cur <= limit : cur >= limit) continue;
    vals.set(nIdx, limit);
    if (!inQ.has(nIdx)) {
      inQ.add(nIdx);
      queue.push(nIdx);
    }
  }
};

const propagateLipschitz = (
  ordered: readonly number[],
  inSet: ReadonlySet<number>,
  fixed: ReadonlyMap<number, number>,
  init: ReadonlyMap<number, number>,
  gridSize: number,
  upper: boolean,
): Map<number, number> => {
  const vals = new Map(init);
  const queue = [...ordered].sort((a, b) =>
    upper ? vals.get(a)! - vals.get(b)! : vals.get(b)! - vals.get(a)!,
  );
  const inQ = new Set<number>(queue);
  for (let head = 0; head < queue.length; head += 1) {
    const idx = queue[head]!;
    inQ.delete(idx);
    visitLipschitzNeighbors(idx, gridSize, inSet, fixed, vals, upper, queue, inQ);
  }
  return vals;
};

/** Enforces exact 1-Lipschitz (`|Δh| <= 1`) voxel column steps across all vertices of a lane set. */
export const solveLaneLipschitzHeights = (
  ordered: readonly number[],
  inSet: ReadonlySet<number>,
  env: Pick<
    VillageTerrainEnv,
    'heights' | 'baseHeights' | 'riverMask' | 'waterLevel' | 'gridSize' | 'seaLevel'
  >,
  mask: Uint8Array,
): void => {
  if (ordered.length === 0) return;
  const fixed = new Map<number, number>();
  for (const idx of ordered) {
    if (isLockedOrWet(env, idx, mask)) fixed.set(idx, Math.round(env.heights[idx]!));
  }
  const { minF, maxF } = bfsFixedBounds(ordered, inSet, fixed, env.gridSize);
  const h0 = new Map<number, number>();
  for (const idx of ordered) {
    const raw = Math.round(env.heights[idx]!);
    const lo = minF.get(idx)!;
    const hi = maxF.get(idx)!;
    h0.set(idx, lo > hi ? Math.floor((lo + hi) * 0.5) : Math.max(lo, Math.min(hi, raw)));
  }
  const up = propagateLipschitz(ordered, inSet, fixed, h0, env.gridSize, true);
  const dn = propagateLipschitz(ordered, inSet, fixed, h0, env.gridSize, false);
  for (const idx of ordered) {
    if (fixed.has(idx)) continue;
    const target = Math.floor((up.get(idx)! + dn.get(idx)!) * 0.5);
    const val = clampAboveNeighborWater(env, idx, target);
    env.heights[idx] = val > target ? Math.ceil(val) : target;
  }
};
