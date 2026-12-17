import {
  DRY_WATER_LEVEL,
  hasStandingWater,
  WATER_FLUSH_OFFSET,
  waterSurface,
  type WorldCompiledCave,
} from './contract';
import { detectCenoteWaterfalls } from './subterranean';
import { clamp01, compareText, smoothstep } from '@ashfox/internal-contracts';
import {
  WATER_BODY_KINDS,
  WORLD_WATER_DEFAULT_SETTINGS,
  type WaterBodyKind,
  type WaterFoamStyle,
  type WaterPresetId,
} from '../../../../../packages/library/sdk/spec/water';
import type { ResolvedWater } from '../../../../../packages/library/sdk/spec/worldManifest';
import { MinHeap } from '../../math/minHeap';
import type { RecordEntry, RecordScope } from '../../project/stdlib/records';
import type {
  WorldBiomeId,
  WorldClimate,
  WorldHydrologySpec,
  WorldSettlementSpec,
  WorldSourceUnit,
  WorldTerrainEdge,
  WorldWaterOverrideSpec,
} from '../../project/world/contract';
import { failWorld } from '../../project/world/parseSpec';
import { presetLabel } from '../presetDesignName';
import type {
  WorldCompiledSettlement,
  WorldHeightfield,
  WorldLake,
  WorldRiver,
  WorldWaterfall,
} from './contract';
import { gridWorldCoord } from './terrain';
import { presetScope, ZERO_SPAN } from './contract';
import { indexSiteExclusions, type SiteExclusions } from './footprint';
import { usesShorelineSite } from './village/contract';

const D8_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const D8_DZ = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);
const D8_DIST = new Float64Array([Math.SQRT2, 1, Math.SQRT2, 1, 1, Math.SQRT2, 1, Math.SQRT2]);
const BLOCKED_RECEIVER = -2;
const FLOOD_DATUM_CLEARANCE_M = 1.25;
const FLOOD_SCAN_RADIUS_M = 3.0;
const FLOOD_VALID_MIN = -1e5;
const VALID_SETTINGS = new Set<string>(['settlement', 'wild', 'any']);

const snapFlushPool = (level: number): number =>
  Math.floor(level - WATER_FLUSH_OFFSET + 1e-4) + WATER_FLUSH_OFFSET;

const comesBefore = (a: number, b: number, filled: Float32Array): boolean =>
  filled[a]! > filled[b]! || (filled[a]! === filled[b]! && a < b);

const swapOrder = (order: Int32Array, a: number, b: number): void => {
  const t = order[a]!;
  order[a] = order[b]!;
  order[b] = t;
};

const insertionSortRange = (
  order: Int32Array,
  filled: Float32Array,
  lo: number,
  hi: number,
): void => {
  for (let i = lo + 1; i <= hi; i += 1) {
    const key = order[i]!;
    let j = i - 1;
    while (j >= lo && comesBefore(key, order[j]!, filled)) {
      order[j + 1] = order[j]!;
      j -= 1;
    }
    order[j + 1] = key;
  }
};

const partitionHeightRange = (
  order: Int32Array,
  filled: Float32Array,
  lo: number,
  hi: number,
): number => {
  const mid = (lo + hi) >> 1;
  if (comesBefore(order[mid]!, order[lo]!, filled)) swapOrder(order, lo, mid);
  if (comesBefore(order[hi]!, order[lo]!, filled)) swapOrder(order, lo, hi);
  if (comesBefore(order[mid]!, order[hi]!, filled)) swapOrder(order, mid, hi);
  const pivot = order[hi]!;
  let i = lo - 1;
  for (let j = lo; j < hi; j += 1) {
    if (comesBefore(order[j]!, pivot, filled)) {
      i += 1;
      swapOrder(order, i, j);
    }
  }
  const p = i + 1;
  order[hi] = order[p]!;
  order[p] = pivot;
  return p;
};

const sortOrderByHeightDesc = (order: Int32Array, filled: Float32Array): void => {
  if (order.length <= 1) return;
  const stackLo = new Int32Array(64);
  const stackHi = new Int32Array(64);
  let sp = 1;
  stackLo[0] = 0;
  stackHi[0] = order.length - 1;
  while (sp > 0) {
    sp -= 1;
    let lo = stackLo[sp]!;
    let hi = stackHi[sp]!;
    while (hi - lo > 16) {
      const p = partitionHeightRange(order, filled, lo, hi);
      if (p - lo < hi - p) {
        stackLo[sp] = p + 1;
        stackHi[sp++] = hi;
        hi = p - 1;
      } else {
        stackLo[sp] = lo;
        stackHi[sp++] = p - 1;
        lo = p + 1;
      }
    }
    if (hi > lo) insertionSortRange(order, filled, lo, hi);
  }
};

const visitPerimeter = (width: number, visit: (index: number) => void): void => {
  for (let z = 0; z < width; z += 1) {
    const row = z * width;
    if (z === 0 || z === width - 1) {
      for (let x = 0; x < width; x += 1) visit(row + x);
    } else {
      visit(row);
      visit(row + width - 1);
    }
  }
};

const priorityFloodFill = (heights: Float32Array, gridSize: number): Float32Array => {
  const count = gridSize * gridSize;
  const filled = new Float32Array(heights);
  const visited = new Uint8Array(count);
  const heap = new MinHeap(count);
  visitPerimeter(gridSize, (i) => {
    visited[i] = 1;
    heap.push(i, heights[i]!);
  });
  while (heap.size > 0) {
    const index = heap.popIndex();
    const priority = heap.lastPriority;
    const cx = index % gridSize;
    const cz = (index - cx) / gridSize;
    for (let d = 0; d < 8; d += 1) {
      const nx = cx + D8_DX[d]!;
      const nz = cz + D8_DZ[d]!;
      if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
      const nIdx = nz * gridSize + nx;
      if (visited[nIdx]) continue;
      visited[nIdx] = 1;
      const nextH = Math.max(heights[nIdx]!, priority + 1e-4);
      filled[nIdx] = nextH;
      heap.push(nIdx, nextH);
    }
  }
  return filled;
};

const downhillReceiver = (
  idx: number,
  filled: Float32Array,
  lockedPads: Uint8Array,
  gridSize: number,
): number => {
  const cx = idx % gridSize;
  const cz = (idx - cx) / gridSize;
  if (cx === 0 || cz === 0 || cx === gridSize - 1 || cz === gridSize - 1) return -1;
  const h = filled[idx]!;
  let bestSlope = 0;
  let bestIdx = -1;
  for (let d = 0; d < 8; d += 1) {
    const nIdx = (cz + D8_DZ[d]!) * gridSize + (cx + D8_DX[d]!);
    const slope = (h - filled[nIdx]!) / D8_DIST[d]!;
    if (slope <= bestSlope) continue;
    if (lockedPads[nIdx]) {
      if (bestIdx < 0) bestIdx = BLOCKED_RECEIVER;
      continue;
    }
    bestSlope = slope;
    bestIdx = nIdx;
  }
  return bestIdx;
};

const computeFlowAccum = (
  filled: Float32Array,
  moisture: Float32Array,
  lockedPads: Uint8Array,
  gridSize: number,
): { readonly flow: Float32Array; readonly downstream: Int32Array } => {
  const count = gridSize * gridSize;
  const flow = new Float32Array(count);
  const downstream = new Int32Array(count).fill(-1);
  const order = new Int32Array(count);
  for (let i = 0; i < count; i += 1) {
    flow[i] = 0.5 + moisture[i]!;
    order[i] = i;
  }
  sortOrderByHeightDesc(order, filled);
  for (let k = 0; k < count; k += 1) {
    const idx = order[k]!;
    if (lockedPads[idx]) continue;
    const bestIdx = downhillReceiver(idx, filled, lockedPads, gridSize);
    downstream[idx] = bestIdx;
    if (bestIdx >= 0) flow[bestIdx]! += flow[idx]!;
  }
  return { flow, downstream };
};

const enqueueOceanNeighbors = (
  cur: number,
  heights: Float32Array,
  gridSize: number,
  seaLevel: number,
  mask: Uint8Array,
  queue: Int32Array,
  qLen: number,
): number => {
  const cx = cur % gridSize;
  const cz = (cur - cx) / gridSize;
  let nextLen = qLen;
  for (let d = 0; d < 8; d += 1) {
    const nx = cx + D8_DX[d]!;
    const nz = cz + D8_DZ[d]!;
    if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
    const nIdx = nz * gridSize + nx;
    if (!mask[nIdx] && heights[nIdx]! <= seaLevel) {
      mask[nIdx] = 1;
      queue[nextLen++] = nIdx;
    }
  }
  return nextLen;
};

const buildOceanMask = (heights: Float32Array, gridSize: number, seaLevel: number): Uint8Array => {
  const count = gridSize * gridSize;
  const mask = new Uint8Array(count);
  const queue = new Int32Array(count);
  let qLen = 0;
  visitPerimeter(gridSize, (i) => {
    if (heights[i]! <= seaLevel) {
      mask[i] = 1;
      queue[qLen++] = i;
    }
  });
  for (let head = 0; head < qLen; head += 1) {
    qLen = enqueueOceanNeighbors(queue[head]!, heights, gridSize, seaLevel, mask, queue, qLen);
  }
  return mask;
};

interface LakeSeed {
  readonly lake: Omit<WorldLake, 'waterLevel'>;
  readonly member: number;
}

interface LakeWorkspace {
  readonly cells: Int32Array;
  readonly visited: Uint8Array;
}

const lakeWorkspace = (count: number): LakeWorkspace => ({
  cells: new Int32Array(count),
  visited: new Uint8Array(count),
});

const collectBasin = (
  work: LakeWorkspace,
  offset: number,
  start: number,
  width: number,
  accepts: (i: number) => boolean,
): number => {
  const { cells, visited } = work;
  let top = cells.length;
  let end = offset;
  cells[--top] = start;
  visited[start] = 1;
  while (top < cells.length) {
    const i = cells[top++]!;
    cells[end++] = i;
    const x = i % width;
    const z = (i - x) / width;
    for (let d = 0; d < 8; d += 1) {
      const nx = x + D8_DX[d]!;
      const nz = z + D8_DZ[d]!;
      if (nx < 0 || nz < 0 || nx >= width || nz >= width) continue;
      const next = nz * width + nx;
      if (visited[next] || !accepts(next)) continue;
      visited[next] = 1;
      cells[--top] = next;
    }
  }
  return end;
};

interface WaterRegion {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly lakeMask: Uint8Array;
  readonly oceanMask: Uint8Array;
  readonly riverMask: Float32Array;
  readonly lockedPads: Uint8Array;
  readonly gridSize: number;
  readonly cellSize: number;
}

interface LakeCandidate {
  readonly offset: number;
  readonly count: number;
  readonly level: number;
  readonly sumX: number;
  readonly sumZ: number;
}

const measureBasin = (
  cells: Int32Array,
  offset: number,
  end: number,
  heights: Float32Array,
  filled: Float32Array,
  width: number,
  size: number,
): LakeCandidate | null => {
  const count = end - offset;
  if (count < 5) return null;
  let [maxDepth, level, sumX, sumZ] = [0, 0, 0, 0];
  for (let k = offset; k < end; k += 1) {
    const i = cells[k]!;
    maxDepth = Math.max(maxDepth, filled[i]! - heights[i]!);
    level += filled[i]!;
    const x = i % width;
    sumX += gridWorldCoord(x, width, size);
    sumZ += gridWorldCoord((i - x) / width, width, size);
  }
  return maxDepth >= 2 ? { offset, count, level: level / count, sumX, sumZ } : null;
};

const commitLakeCandidate = (
  cells: Int32Array,
  c: LakeCandidate,
  id: string,
  region: WaterRegion,
): LakeSeed['lake'] => {
  const { heights, waterLevel, lakeMask, cellSize } = region;
  const safeLevel = Math.floor(c.level) + 0.85;
  for (let k = 0; k < c.count; k += 1) {
    const idx = cells[c.offset + k]!;
    lakeMask[idx] = 1;
    if (Math.round(heights[idx]!) >= safeLevel - 0.1) {
      heights[idx] = Math.min(heights[idx]!, Math.floor(safeLevel) - 1);
    }
    if (safeLevel > waterLevel[idx]!) waterLevel[idx] = safeLevel;
  }
  return {
    id,
    center: [c.sumX / c.count, c.sumZ / c.count],
    radius: Math.sqrt((c.count * cellSize * cellSize) / Math.PI),
    cellCount: c.count,
  };
};

const extractLakes = (
  region: WaterRegion,
  filled: Float32Array,
  size: number,
  seaLevel: number,
  maxLakes: number,
  work: LakeWorkspace,
): LakeSeed[] => {
  const { heights, gridSize, lockedPads } = region;
  const count = gridSize * gridSize;
  const { visited, cells } = work;
  const accepts = (i: number) =>
    !lockedPads[i] && filled[i]! - heights[i]! >= 0.4 && heights[i]! > seaLevel;
  const candidates: LakeCandidate[] = [];
  let offset = 0;
  for (let i = 0; i < count; i += 1) {
    if (visited[i] || !accepts(i) || filled[i]! - heights[i]! < 0.75) continue;
    const end = collectBasin(work, offset, i, gridSize, accepts);
    const candidate = measureBasin(cells, offset, end, heights, filled, gridSize, size);
    if (candidate) {
      candidates.push(candidate);
      offset = end;
    }
  }
  candidates.sort((a, b) => b.count - a.count);
  const limit =
    maxLakes === 1 ? candidates.length : Math.min(candidates.length, Math.round(maxLakes));
  return candidates.slice(0, limit).map((c, li) => ({
    member: cells[c.offset]!,
    lake: commitLakeCandidate(cells, c, `lake_${li + 1}`, region),
  }));
};

const carveTerminusPond = (termIdx: number, flow: number, ctx: RiverTraceCtx): void => {
  const { heights, waterLevel, lakeMask, lockedPads, lakes, gridSize, size, cellSize } = ctx;
  const rawX = termIdx % gridSize;
  const rawZ = (termIdx - rawX) / gridSize;
  const margin = Math.max(3, Math.ceil(5 / cellSize));
  const cx = Math.max(margin, Math.min(gridSize - 1 - margin, rawX));
  const cz = Math.max(margin, Math.min(gridSize - 1 - margin, rawZ));
  const radiusM = Math.min(8.5, Math.max(4.5, 3.2 + Math.sqrt(flow) * 0.25));
  const member = cz * gridSize + cx;
  if (cx >= gridSize - 1 || cz >= gridSize - 1 || lockedPads[member]) return;
  const pondLevel = Math.floor(heights[member]!) + 0.85;
  const reach = Math.min(gridSize - 1, Math.ceil(radiusM / cellSize));
  const width = 2 * reach + 1;
  const work = lakeWorkspace(width * width);
  const [left, top] = [cx - reach, cz - reach];
  const cellCount = collectBasin(work, 0, reach * width + reach, width, (i) => {
    const [x, z] = [left + (i % width), top + Math.floor(i / width)];
    if (x <= 0 || z <= 0 || x >= gridSize - 1 || z >= gridSize - 1) return false;
    return !lockedPads[z * gridSize + x] && Math.hypot(x - cx, z - cz) * cellSize <= radiusM;
  });
  for (let k = 0; k < cellCount; k += 1) {
    const i = work.cells[k]!;
    const [x, z] = [left + (i % width), top + Math.floor(i / width)];
    const idx = z * gridSize + x;
    const t = 1 - clamp01((Math.hypot(x - cx, z - cz) * cellSize) / radiusM);
    const bedTarget = pondLevel - (0.95 + t * 1.4);
    if (heights[idx]! > bedTarget) heights[idx] = bedTarget;
    lakeMask[idx] = 1;
    if (pondLevel > waterLevel[idx]!) waterLevel[idx] = pondLevel;
  }
  lakes.push({
    member,
    lake: {
      id: `lake_${lakes.length + 1}`,
      center: [gridWorldCoord(cx, gridSize, size), gridWorldCoord(cz, gridSize, size)],
      radius: radiusM,
      cellCount,
    },
  });
};

interface RiverStep {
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

interface RiverTraceCtx extends WaterRegion {
  hasChannel: boolean;
  readonly preCarveHeights: Float32Array;
  readonly flow: Float32Array;
  readonly downstream: Int32Array;
  readonly claimed: Uint8Array;
  readonly lakes: LakeSeed[];
  readonly size: number;
  readonly seaLevel: number;
  readonly edge: WorldTerrainEdge;
  readonly highRelief: boolean;
}

const measureStepBankCap = (
  ctx: RiverTraceCtx,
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
      minCap = Math.min(minCap, Math.round(ctx.preCarveHeights[ni]!) - 0.12);
    }
  }
  return minCap;
};

const buildPoolAndDropProfile = (
  steps: readonly RiverStep[],
  ctx: RiverTraceCtx,
): { readonly pools: readonly number[]; readonly plunges: readonly boolean[] } => {
  const minPool = ctx.edge === 'ocean' ? ctx.seaLevel + WATER_FLUSH_OFFSET : DRY_WATER_LEVEL;
  const pools: number[] = [];
  const plunges: boolean[] = [];
  if (steps.length === 0) return { pools, plunges };
  const targetLevel = (s: RiverStep) => {
    const desired = snapFlushPool(s.preH - Math.min(0.85, 0.25 + s.carveDepth * 0.16) + 0.35);
    return Math.max(minPool, Math.min(snapFlushPool(s.bankCap), desired));
  };
  let curPool = targetLevel(steps[0]!);
  for (const s of steps) {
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

const minDryBankCap = (idx: number, ctx: WaterRegion): number => {
  const { heights, waterLevel, riverMask, lakeMask, oceanMask, gridSize } = ctx;
  const x = idx % gridSize;
  const z = (idx - x) / gridSize;
  let cap = Infinity;
  const check = (ni: number) => {
    const dry = !lakeMask[ni] && !oceanMask[ni] && riverMask[ni]! < 0.22;
    if (dry && !hasStandingWater(waterLevel[ni]!, Math.round(heights[ni]!))) {
      cap = Math.min(cap, Math.round(heights[ni]!) - 0.12);
    }
  };
  for (const d of [-1, 1]) {
    if (x + d >= 0 && x + d < gridSize) check(idx + d);
    if (z + d >= 0 && z + d < gridSize) check(idx + d * gridSize);
  }
  return cap;
};

const lowerBed = (ctx: WaterRegion, i: number): void => {
  if (!hasStandingWater(ctx.waterLevel[i]!, Math.round(ctx.heights[i]!))) {
    ctx.heights[i] = Math.min(ctx.heights[i]!, ctx.waterLevel[i]! - WATER_FLUSH_OFFSET);
  }
};

const pullRiverCap = (
  caps: Float32Array,
  waterLevel: Float32Array,
  inRegion: (i: number) => boolean,
  i: number,
  ni: number,
): void => {
  if (inRegion(ni) && Math.abs(waterLevel[i]! - waterLevel[ni]!) < 0.08) {
    caps[i] = Math.min(caps[i]!, caps[ni]!);
  }
};

const relaxRiverCapsPass = (
  caps: Float32Array,
  waterLevel: Float32Array,
  gridSize: number,
  inRegion: (i: number) => boolean,
): void => {
  for (let i = 0; i < caps.length; i += 1) {
    if (!inRegion(i)) continue;
    const x = i % gridSize;
    const z = (i - x) / gridSize;
    if (x > 0) pullRiverCap(caps, waterLevel, inRegion, i, i - 1);
    if (x + 1 < gridSize) pullRiverCap(caps, waterLevel, inRegion, i, i + 1);
    if (z > 0) pullRiverCap(caps, waterLevel, inRegion, i, i - gridSize);
    if (z + 1 < gridSize) pullRiverCap(caps, waterLevel, inRegion, i, i + gridSize);
  }
};

const containRivers = (ctx: WaterRegion): void => {
  const { heights, waterLevel, lockedPads, gridSize, riverMask, lakeMask, oceanMask } = ctx;
  const inRegion = (i: number) => riverMask[i]! >= 0.22 && !lakeMask[i] && !oceanMask[i];
  const caps = new Float32Array(heights.length).fill(Infinity);
  for (let i = 0; i < caps.length; i += 1) {
    if (inRegion(i) && !lockedPads[i]) caps[i] = minDryBankCap(i, ctx);
  }
  for (let pass = 0; pass < 4; pass += 1) relaxRiverCapsPass(caps, waterLevel, gridSize, inRegion);
  for (let i = 0; i < caps.length; i += 1) {
    if (!inRegion(i) || lockedPads[i]) continue;
    if (waterLevel[i]! > caps[i]!) waterLevel[i] = snapFlushPool(caps[i]!);
    lowerBed(ctx, i);
  }
};

const containLakes = (ctx: WaterRegion, work: LakeWorkspace): void => {
  const { lakeMask, lockedPads, gridSize, waterLevel } = ctx;
  const { cells, visited } = work;
  visited.fill(0);
  const accepts = (i: number) => !!lakeMask[i] && !lockedPads[i];
  for (let i = 0; i < lakeMask.length; i += 1) {
    if (visited[i] || !accepts(i)) continue;
    const end = collectBasin(work, 0, i, gridSize, accepts);
    let [cap, level] = [Infinity, Infinity];
    for (let k = 0; k < end; k += 1) {
      const j = cells[k]!;
      cap = Math.min(cap, minDryBankCap(j, ctx));
      level = Math.min(level, waterLevel[j]!);
    }
    cap = Math.fround(cap);
    if (level > cap) level = snapFlushPool(cap);
    for (let k = 0; k < end; k += 1) {
      waterLevel[cells[k]!] = level;
      lowerBed(ctx, cells[k]!);
    }
  }
};

const stampRiverCell = (
  ctx: RiverTraceCtx,
  nIdx: number,
  distM: number,
  maxDist: number,
  baseCenterH: number,
  carveDepth: number,
  poolLevel: number,
  isPool = false,
): void => {
  if (ctx.lockedPads[nIdx] || ctx.lakeMask[nIdx] || ctx.oceanMask[nIdx]) return;
  const t = 1 - clamp01(distM / maxDist);
  const preH = ctx.preCarveHeights[nIdx]!;
  const rawCarved = Math.max(preH - carveDepth * 1.6, baseCenterH - carveDepth * Math.pow(t, 0.65));
  const carved = isPool ? Math.min(rawCarved, poolLevel - 1.15) : rawCarved;
  if (ctx.heights[nIdx]! > carved) ctx.heights[nIdx] = carved;
  if (!isPool && t > ctx.riverMask[nIdx]!) ctx.riverMask[nIdx] = t;
  if (!isPool && t >= 0.22) {
    ctx.hasChannel = true;
    const bankCeiling = Math.min(baseCenterH, preH) - 0.12;
    const minWater = ctx.edge === 'ocean' ? ctx.seaLevel + WATER_FLUSH_OFFSET : DRY_WATER_LEVEL;
    const wLvl = Math.max(minWater, Math.min(poolLevel, bankCeiling));
    if (wLvl > ctx.waterLevel[nIdx]!) ctx.waterLevel[nIdx] = wLvl;
  }
};

const stampRiverDisc = (
  ctx: RiverTraceCtx,
  cx: number,
  cz: number,
  maxDist: number,
  carveDepth: number,
  poolLevel: number,
  isPool: boolean,
): void => {
  const bankDist = !isPool && ctx.highRelief ? maxDist * 1.45 : maxDist;
  const radCells = Math.max(1, Math.ceil(bankDist / ctx.cellSize));
  const baseCenterH = ctx.preCarveHeights[cz * ctx.gridSize + cx]!;
  const [minZ, maxZ] = [Math.max(1, cz - radCells), Math.min(ctx.gridSize - 2, cz + radCells)];
  const [minX, maxX] = [Math.max(1, cx - radCells), Math.min(ctx.gridSize - 2, cx + radCells)];
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const [dz, rowBase] = [nz - cz, nz * ctx.gridSize];
    for (let nx = minX; nx <= maxX; nx += 1) {
      const distM = Math.hypot(nx - cx, dz) * ctx.cellSize;
      if (distM <= maxDist) {
        stampRiverCell(
          ctx,
          rowBase + nx,
          distM,
          maxDist,
          baseCenterH,
          carveDepth,
          poolLevel,
          isPool,
        );
      } else if (!isPool && distM <= bankDist && !ctx.lockedPads[rowBase + nx]) {
        const shoreT = 0.2 * (1 - (distM - maxDist) / Math.max(1e-4, bankDist - maxDist));
        if (shoreT > ctx.riverMask[rowBase + nx]!) ctx.riverMask[rowBase + nx] = shoreT;
      }
    }
  }
};

type RiverEnd =
  | { readonly kind: 'water' | 'confluence'; readonly idx: number; readonly height: number }
  | { readonly kind: 'edge' | 'flat' };

const isGridBorder = (idx: number, gridSize: number): boolean => {
  const x = idx % gridSize;
  const z = (idx - x) / gridSize;
  return x <= 1 || z <= 1 || x >= gridSize - 2 || z >= gridSize - 2;
};

const riverTerminus = (cur: number, length: number, ctx: RiverTraceCtx): RiverEnd | null => {
  if (ctx.lakeMask[cur]) return { kind: 'water', idx: cur, height: ctx.heights[cur]! };
  if (
    ctx.edge === 'ocean' &&
    (ctx.oceanMask[cur] === 1 || ctx.preCarveHeights[cur]! <= ctx.seaLevel)
  )
    return { kind: 'water', idx: cur, height: ctx.seaLevel };
  if (length > 4 && ctx.claimed[cur])
    return { kind: 'confluence', idx: cur, height: ctx.heights[cur]! };
  return null;
};

const planRiverPath = (
  startIdx: number,
  ctx: RiverTraceCtx,
  channel: number[],
): RiverEnd | null => {
  channel.length = 0;
  let cur = startIdx;
  while (channel.length < ctx.gridSize * 2) {
    if (ctx.lockedPads[cur]) return null;
    const water = riverTerminus(cur, channel.length, ctx);
    if (water) return water;
    channel.push(cur);
    const next = ctx.downstream[cur]!;
    if (next === BLOCKED_RECEIVER) return null;
    if (next < 0) return { kind: 'flat' };
    if (isGridBorder(next, ctx.gridSize)) return { kind: 'edge' };
    cur = next;
  }
  return null;
};

const riverWidthM = (flow: number, highRelief: boolean): number => {
  const s = Math.sqrt(flow);
  return highRelief ? Math.min(5.6, 1.3 + s * 0.13) : Math.min(3.4, 1.2 + s * 0.09);
};

const riverCarveDepth = (flow: number, highRelief: boolean): number => {
  const s = Math.sqrt(flow);
  return highRelief ? Math.min(3.8, 0.9 + s * 0.085) : Math.min(2.4, 0.8 + s * 0.06);
};

const carveRiver = (
  channel: readonly number[],
  end: RiverEnd,
  id: string,
  ctx: RiverTraceCtx,
): WorldRiver => {
  let maxFlow = 0;
  const steps = channel.map((idx): RiverStep => {
    const cx = idx % ctx.gridSize;
    const cz = (idx - cx) / ctx.gridSize;
    const flow = ctx.flow[idx]!;
    maxFlow = Math.max(maxFlow, flow);
    const radiusM = Math.max(
      ctx.cellSize * 1.45,
      riverWidthM(flow, ctx.highRelief) * (ctx.highRelief ? 0.72 : 0.7),
    );
    return {
      cx,
      cz,
      idx,
      wx: gridWorldCoord(cx, ctx.gridSize, ctx.size),
      wz: gridWorldCoord(cz, ctx.gridSize, ctx.size),
      radiusM,
      carveDepth: riverCarveDepth(flow, ctx.highRelief),
      bankCap: measureStepBankCap(ctx, cx, cz, radiusM),
      preH: ctx.preCarveHeights[idx]!,
    };
  });
  if (!('idx' in end) && ctx.edge === 'landlocked') {
    carveTerminusPond(channel[channel.length - 1]!, maxFlow, ctx);
  }
  const { pools, plunges } = buildPoolAndDropProfile(steps, ctx);
  const points: [number, number, number][] = [];
  for (let k = 0; k < steps.length; k += 1) {
    const s = steps[k]!;
    const pool = pools[k]!;
    stampRiverDisc(ctx, s.cx, s.cz, s.radiusM, s.carveDepth, pool, false);
    if (plunges[k]) {
      stampRiverDisc(
        ctx,
        s.cx,
        s.cz,
        Math.min(3.0, s.radiusM * 1.15),
        s.carveDepth + 1.1,
        pool,
        true,
      );
    }
    for (const offset of [0, -1, 1, -ctx.gridSize, ctx.gridSize]) {
      const bank = s.idx + offset;
      if (!ctx.lockedPads[bank] && ctx.waterLevel[bank]! > DRY_WATER_LEVEL) ctx.claimed[bank] = 1;
    }
    points.push([s.wx, ctx.heights[s.idx]!, s.wz]);
  }
  if ('idx' in end) {
    points.push([
      gridWorldCoord(end.idx % ctx.gridSize, ctx.gridSize, ctx.size),
      end.height,
      gridWorldCoord(Math.floor(end.idx / ctx.gridSize), ctx.gridSize, ctx.size),
    ]);
  }
  return { id, points, maxFlow, width: riverWidthM(maxFlow, ctx.highRelief) };
};

const pickRiversPass = (
  sources: readonly number[],
  ctx: RiverTraceCtx,
  minSep: number,
  maxRivers: number,
  minEdgeRun: number,
  picked: [number, number][],
  rivers: WorldRiver[],
): void => {
  const channel: number[] = [];
  for (let i = 0; i < sources.length && rivers.length < maxRivers; i += 1) {
    const startIdx = sources[i]!;
    const sx = startIdx % ctx.gridSize;
    const sz = (startIdx - sx) / ctx.gridSize;
    if (ctx.claimed[startIdx] || picked.some(([px, pz]) => Math.hypot(px - sx, pz - sz) < minSep))
      continue;
    const end = planRiverPath(startIdx, ctx, channel);
    if (!end || channel.length + Number(end.kind === 'water') < 6) continue;
    if (ctx.edge === 'ocean' && end.kind === 'flat') continue;
    if (ctx.edge === 'landlocked' && end.kind === 'edge' && channel.length < minEdgeRun) continue;
    picked.push([sx, sz]);
    rivers.push(carveRiver(channel, end, `river_${rivers.length + 1}`, ctx));
  }
};

const traceRivers = (ctx: RiverTraceCtx, riverTarget: number): WorldRiver[] => {
  const count = ctx.gridSize * ctx.gridSize;
  const minFlow = Math.max(18, ctx.gridSize * 0.42);
  const sources: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const ok = !ctx.lakeMask[i] && !ctx.lockedPads[i] && ctx.heights[i]! > ctx.seaLevel + 6;
    if (ok && ctx.flow[i]! >= minFlow && ctx.downstream[i]! >= 0) sources.push(i);
  }
  sources.sort((a, b) => ctx.heights[b]! - ctx.heights[a]! || ctx.flow[b]! - ctx.flow[a]! || a - b);
  const maxRivers = Math.max(1, Math.round(riverTarget));
  const minEdgeRun = Math.max(24, Math.floor(ctx.gridSize * 0.22));
  const picked: [number, number][] = [];
  const rivers: WorldRiver[] = [];
  pickRiversPass(
    sources,
    ctx,
    Math.max(10, Math.floor(ctx.gridSize / 4)),
    maxRivers,
    minEdgeRun,
    picked,
    rivers,
  );
  if (rivers.length < maxRivers) {
    pickRiversPass(
      sources,
      ctx,
      Math.max(6, Math.floor(ctx.gridSize / 8)),
      maxRivers,
      minEdgeRun,
      picked,
      rivers,
    );
  }
  if (ctx.hasChannel) containRivers(ctx);
  return rivers;
};

const resolveHydrologyHighRelief = (heights: Float32Array, override?: boolean): boolean => {
  if (override !== undefined) return override;
  let [minH, maxH] = [Infinity, -Infinity];
  for (let i = 0; i < heights.length; i += 1) {
    const h = heights[i]!;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  return maxH - minH >= 88;
};

export interface WorldHydrologyResult {
  readonly lakes: readonly WorldLake[];
  readonly rivers: readonly WorldRiver[];
  readonly lakeMask: Uint8Array;
  readonly oceanMask: Uint8Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
}

/** Computes depression-filled lakes, D8 flow accumulation, quantization-safe river channels, and terminus tarns. */
export const compileHydrology = (
  heights: Float32Array,
  moisture: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
  spec: WorldHydrologySpec,
  edge: WorldTerrainEdge,
  lockedPads: Uint8Array,
  highReliefOverride?: boolean,
): WorldHydrologyResult => {
  const count = gridSize * gridSize;
  const oceanMask =
    edge === 'ocean' ? buildOceanMask(heights, gridSize, seaLevel) : new Uint8Array(count);
  const [riverMask, lakeMask] = [new Float32Array(count), new Uint8Array(count)];
  const waterLevel = new Float32Array(count).fill(DRY_WATER_LEVEL);
  for (let i = 0; i < count; i += 1) {
    if (heights[i]! <= seaLevel && !lockedPads[i]) waterLevel[i] = seaLevel + WATER_FLUSH_OFFSET;
  }
  const masks = { riverMask, waterLevel, lakeMask, oceanMask };
  if (spec.lakes <= 0 && spec.rivers <= 0) return { ...masks, lakes: [], rivers: [] };
  const region: WaterRegion = { ...masks, heights, lockedPads, gridSize, cellSize };
  const preCarveHeights = spec.rivers > 0 ? new Float32Array(heights) : null;
  const filled = priorityFloodFill(heights, gridSize);
  const work = spec.lakes > 0 ? lakeWorkspace(count) : null;
  const seeds = work ? extractLakes(region, filled, size, seaLevel, spec.lakes, work) : [];
  let rivers: WorldRiver[] = [];
  if (preCarveHeights) {
    const ctx: RiverTraceCtx = {
      ...region,
      ...computeFlowAccum(filled, moisture, lockedPads, gridSize),
      hasChannel: false,
      preCarveHeights,
      claimed: new Uint8Array(count),
      lakes: seeds,
      size,
      seaLevel,
      edge,
      highRelief: resolveHydrologyHighRelief(preCarveHeights, highReliefOverride),
    };
    rivers = traceRivers(ctx, spec.rivers);
  }
  if (seeds.length) containLakes(region, work ?? lakeWorkspace(count));
  if (rivers.length) {
    const [half, cell] = [size * 0.5, size / (gridSize - 1)];
    rivers = rivers.map((r) => ({
      ...r,
      points: r.points.map(([wx, wy, wz]) => {
        const gx = Math.max(0, Math.min(gridSize - 1, Math.round((wx + half) / cell)));
        const gz = Math.max(0, Math.min(gridSize - 1, Math.round((wz + half) / cell)));
        return [wx, Math.min(wy, heights[gz * gridSize + gx]!), wz] as const;
      }),
    }));
  }
  const lakes = seeds.map(({ lake, member }) => ({ ...lake, waterLevel: waterLevel[member]! }));
  return { ...masks, lakes, rivers };
};

const quinticFade = (edge0: number, edge1: number, x: number): number => {
  if (edge0 === edge1) return x >= edge1 ? 1 : 0;
  const u = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return u * u * u * (u * (u * 6 - 15) + 10);
};

const sampleSiteMeanHeight = (
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  sx: number,
  sz: number,
  seaLevel: number,
): number => {
  const rad = Math.max(2, Math.ceil(6 / cellSize));
  const half = size * 0.5;
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((sx + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((sz + half) / cellSize)));
  let [sum, count] = [0, 0];
  for (let dz = -rad; dz <= rad; dz += 1) {
    const nz = cz + dz;
    if (nz < 0 || nz >= gridSize) continue;
    for (let dx = -rad; dx <= rad; dx += 1) {
      const nx = cx + dx;
      if (nx < 0 || nx >= gridSize || Math.hypot(dx, dz) * cellSize > 6) continue;
      const h = heights[nz * gridSize + nx]!;
      if (h > seaLevel + 0.5) {
        sum += h;
        count += 1;
      }
    }
  }
  return count > 0 ? sum / count : seaLevel + 3;
};

const applyEnvelopeCell = (
  idx: number,
  dist: number,
  coreR: number,
  outerR: number,
  lockR: number,
  targetE: number,
  preserveShore: boolean,
  useDeflect: boolean,
  seaLevel: number,
  heights: Float32Array,
  siteLocked: Uint8Array,
): void => {
  const curH = heights[idx]!;
  if (preserveShore && curH <= seaLevel + 1.5) return;
  const t =
    dist <= coreR
      ? 1
      : useDeflect
        ? smoothstep(outerR, coreR, dist)
        : quinticFade(outerR, coreR, dist);
  const ringDist = Math.abs(dist - coreR);
  const deflectLift = useDeflect && curH < targetE && ringDist <= 5 ? (1 - ringDist / 5) * 1.2 : 0;
  const desired = targetE + deflectLift;
  const w = useDeflect && curH > desired ? 0 : t;
  if (w > 0) heights[idx] = curH * (1 - w) + desired * w;
  if (dist <= lockR && heights[idx]! > seaLevel + 1.5) siteLocked[idx] = 1;
};

const resolveEnvelopeRadii = (
  spec: WorldSettlementSpec,
  preserveShore: boolean,
  pioneer: boolean,
) => {
  const smallPad =
    !pioneer && spec.radius <= 20
      ? spec.radius + Math.min(6, Math.max(2, spec.flatten.blend * 0.5))
      : spec.radius;
  const capped = preserveShore
    ? Math.max(10, Math.min(spec.radius * 0.72, 22))
    : Math.max(10, Math.min(smallPad, 26));
  const coreR = pioneer
    ? preserveShore
      ? Math.max(10, Math.round(spec.radius * 0.85))
      : Math.max(10, spec.radius)
    : capped;
  const lockR = preserveShore ? coreR * 0.85 : coreR;
  const outerR = pioneer
    ? coreR + Math.max(10, Math.min(28, spec.flatten.blend))
    : coreR + Math.min(10, Math.max(5, spec.flatten.blend * 0.6));
  return { coreR, lockR, outerR };
};

const applySingleSiteEnvelope = (
  exclusions: SiteExclusions,
  seaLevel: number,
  spec: WorldSettlementSpec,
  preserveShore: boolean,
  heights: Float32Array,
  siteLocked: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
): void => {
  const pioneer = spec.flatten.elevation !== undefined;
  const { coreR, lockR, outerR } = resolveEnvelopeRadii(spec, preserveShore, pioneer);
  const targetE =
    spec.flatten.elevation ??
    Math.max(
      seaLevel + 2.5,
      Math.round(
        sampleSiteMeanHeight(heights, gridSize, size, cellSize, spec.at[0], spec.at[1], seaLevel),
      ),
    );
  const half = size * 0.5;
  const minX = Math.max(0, Math.floor((spec.at[0] - outerR + half) / cellSize));
  const maxX = Math.min(gridSize - 1, Math.ceil((spec.at[0] + outerR + half) / cellSize));
  const minZ = Math.max(0, Math.floor((spec.at[1] - outerR + half) / cellSize));
  const maxZ = Math.min(gridSize - 1, Math.ceil((spec.at[1] + outerR + half) / cellSize));
  for (let gz = minZ; gz <= maxZ; gz += 1) {
    const wz = gridWorldCoord(gz, gridSize, size);
    const row = gz * gridSize;
    for (let gx = minX; gx <= maxX; gx += 1) {
      const wx = gridWorldCoord(gx, gridSize, size);
      const dist = Math.hypot(wx - spec.at[0], wz - spec.at[1]);
      if (dist > outerR || exclusions(row + gx, dist, coreR, spec.radius)) continue;
      applyEnvelopeCell(
        row + gx,
        dist,
        coreR,
        outerR,
        lockR,
        targetE,
        preserveShore,
        !pioneer,
        seaLevel,
        heights,
        siteLocked,
      );
    }
  }
};

/** Applies pre-hydrology site envelopes and deflection crowns around settlements. */
export const applyPreHydrologySiteEnvelopes = (
  source: WorldSourceUnit,
  heights: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
): Uint8Array => {
  const siteLocked = new Uint8Array(gridSize * gridSize);
  if (!source.settlements.length) return siteLocked;
  const exclusions = indexSiteExclusions(source, gridSize, size);
  const terrain = { seaLevel: source.terrain.seaLevel, heights, gridSize, size, cellSize };
  const shoreline = source.settlements.map((spec) => usesShorelineSite(spec, terrain));
  for (const [i, spec] of source.settlements.entries()) {
    applySingleSiteEnvelope(
      exclusions,
      source.terrain.seaLevel,
      spec,
      shoreline[i]!,
      heights,
      siteLocked,
      gridSize,
      size,
      cellSize,
    );
  }
  return siteLocked;
};

interface DiskSpanGroup {
  readonly halfSpan: number;
  readonly absDzList: number[];
}

const buildDiskSpanGroups = (
  radCells: number,
  gridSize: number,
  cellSize: number,
): readonly DiskSpanGroup[] => {
  const maxSpan = Math.min(radCells, gridSize - 1);
  const groups: DiskSpanGroup[] = [];
  let cursor = maxSpan;
  for (let absDz = 0; absDz <= maxSpan; absDz += 1) {
    while (cursor >= 0 && Math.hypot(cursor, absDz) * cellSize > FLOOD_SCAN_RADIUS_M) cursor -= 1;
    if (cursor < 0) break;
    const prev = groups[groups.length - 1];
    if (prev && prev.halfSpan === cursor) prev.absDzList.push(absDz);
    else groups.push({ halfSpan: cursor, absDzList: [absDz] });
  }
  return groups;
};

const queryRowRangeMax = (
  table: Float32Array,
  gridSize: number,
  left: number,
  right: number,
): number => {
  const k = 31 - Math.clz32(right - left + 1);
  const base = k * gridSize;
  return Math.max(table[base + left]!, table[base + right - (1 << k) + 1]!);
};

const computeRowWindowMax = (
  table: Float32Array,
  gridSize: number,
  halfSpan: number,
  xStart: number,
  xEnd: number,
  rowMax: Float32Array,
): void => {
  if (halfSpan === 0) {
    for (let x = xStart; x <= xEnd; x += 1) rowMax[x] = table[x]!;
    return;
  }
  const interiorStart = Math.max(xStart, halfSpan);
  const interiorEnd = Math.min(xEnd, gridSize - 1 - halfSpan);
  if (interiorStart > interiorEnd) {
    for (let x = xStart; x <= xEnd; x += 1) {
      rowMax[x] = queryRowRangeMax(
        table,
        gridSize,
        Math.max(0, x - halfSpan),
        Math.min(gridSize - 1, x + halfSpan),
      );
    }
    return;
  }
  for (let x = xStart; x < interiorStart; x += 1) {
    rowMax[x] = queryRowRangeMax(table, gridSize, 0, x + halfSpan);
  }
  const k = 31 - Math.clz32(2 * halfSpan + 1);
  const base = k * gridSize;
  const rightShift = halfSpan - (1 << k) + 1;
  for (let x = interiorStart; x <= interiorEnd; x += 1) {
    rowMax[x] = Math.max(table[base + x - halfSpan]!, table[base + x + rightShift]!);
  }
  for (let x = interiorEnd + 1; x <= xEnd; x += 1) {
    rowMax[x] = queryRowRangeMax(table, gridSize, x - halfSpan, gridSize - 1);
  }
};

const scatterRowSpans = (
  out: Float32Array,
  table: Float32Array,
  rowMax: Float32Array,
  groups: readonly DiskSpanGroup[],
  z: number,
  gridSize: number,
  minWetX: number,
  maxWetX: number,
): void => {
  const applyRow = (dstRow: number, xStart: number, xEnd: number) => {
    for (let gx = xStart; gx <= xEnd; gx += 1) {
      if (rowMax[gx]! > out[dstRow + gx]!) out[dstRow + gx] = rowMax[gx]!;
    }
  };
  for (const group of groups) {
    const xStart = Math.max(0, minWetX - group.halfSpan);
    const xEnd = Math.min(gridSize - 1, maxWetX + group.halfSpan);
    computeRowWindowMax(table, gridSize, group.halfSpan, xStart, xEnd, rowMax);
    for (const absDz of group.absDzList) {
      if (z - absDz >= 0) applyRow((z - absDz) * gridSize, xStart, xEnd);
      if (absDz > 0 && z + absDz < gridSize) applyRow((z + absDz) * gridSize, xStart, xEnd);
    }
  }
};

const fillWetFloodRow = (
  heights: Float32Array,
  waterLevel: Float32Array,
  seaLevel: number,
  rowOffset: number,
  gridSize: number,
  table: Float32Array,
  maxLog: number,
): readonly [number, number] => {
  let [minWetX, maxWetX] = [gridSize, -1];
  for (let x = 0; x < gridSize; x += 1) {
    const v = waterSurface(waterLevel[rowOffset + x]!, heights[rowOffset + x]!, seaLevel);
    if (v > FLOOD_VALID_MIN) {
      table[x] = v + FLOOD_DATUM_CLEARANCE_M;
      if (x < minWetX) minWetX = x;
      maxWetX = x;
    } else table[x] = DRY_WATER_LEVEL;
  }
  if (minWetX > maxWetX) return [minWetX, maxWetX];
  for (let k = 1; k <= maxLog; k += 1) {
    const [step, limit, prevBase, currBase] = [
      1 << (k - 1),
      gridSize - (1 << k),
      (k - 1) * gridSize,
      k * gridSize,
    ];
    for (let x = 0; x <= limit; x += 1) {
      table[currBase + x] = Math.max(table[prevBase + x]!, table[prevBase + x + step]!);
    }
  }
  return [minWetX, maxWetX];
};

/** Computes the hydrostatic flood-floor datum `maxNeighborWaterSurface(r=3m) + 1.25m` per cell. */
export const computeFloodFloorGrid = (
  heights: Float32Array,
  waterLevel: Float32Array,
  _riverMask: Float32Array,
  seaLevel: number,
  gridSize: number,
  cellSize: number,
): Float32Array => {
  if (gridSize <= 0) return new Float32Array(0);
  const out = new Float32Array(gridSize * gridSize).fill(DRY_WATER_LEVEL);
  const groups = buildDiskSpanGroups(
    Math.max(1, Math.ceil(FLOOD_SCAN_RADIUS_M / cellSize)),
    gridSize,
    cellSize,
  );
  if (groups.length === 0) return out;
  const maxLog = 31 - Math.clz32(Math.min(gridSize, 2 * groups[0]!.halfSpan + 1));
  const table = new Float32Array((maxLog + 1) * gridSize);
  const rowMax = new Float32Array(gridSize);
  for (let z = 0; z < gridSize; z += 1) {
    const [minWetX, maxWetX] = fillWetFloodRow(
      heights,
      waterLevel,
      seaLevel,
      z * gridSize,
      gridSize,
      table,
      maxLog,
    );
    if (minWetX <= maxWetX)
      scatterRowSpans(out, table, rowMax, groups, z, gridSize, minWetX, maxWetX);
  }
  return out;
};

type WaterSetting = 'settlement' | 'wild' | 'any';
type WaterBiomeMatch = WorldBiomeId | WorldClimate | 'any';

interface WaterPresetFields {
  readonly preset: WaterPresetId;
  readonly extinctionPerMeter: readonly [number, number, number];
  readonly shoreExtinctionPerMeter: readonly [number, number, number];
  readonly scatterAlbedo: readonly [number, number, number];
  readonly fresnelF0: number;
  readonly fresnelMax: number;
  readonly minSurfaceAlpha: number;
  readonly ggxRoughness: number;
  readonly toksvigDistMeters: number;
  readonly toksvigRoughnessGain: number;
  readonly refractionStrength: number;
  readonly causticStrength: number;
  readonly foamStyle: WaterFoamStyle;
  readonly foamStrength: number;
  readonly foamBandWidthM: number;
  readonly foamPersistenceS: number;
  readonly waveScale: number;
  readonly choppiness: number;
  readonly flowSpeedScale: number;
  readonly clarity: number;
}

export interface ResolvedWorldWaterLibrary {
  readonly select: (id: string, file: string) => WaterPresetFields;
  readonly presets: Readonly<Record<WaterPresetId, WaterPresetFields>>;
  readonly rules: ReadonlyMap<string, WaterPresetId>;
}

interface WaterResolveEnv {
  readonly heightfield: WorldHeightfield;
  readonly rivers: readonly WorldRiver[];
  readonly lakes: readonly WorldLake[];
  readonly waterfalls: readonly WorldWaterfall[];
  readonly settlements: readonly WorldCompiledSettlement[];
}

const isBodyKind = (v: string): v is WaterBodyKind =>
  (WATER_BODY_KINDS as readonly string[]).includes(v);

const projectWater = ({ id: design, value: v }: RecordEntry<'water_preset'>): WaterPresetFields => {
  const extinctionPerMeter = Object.freeze([
    v.extinction_r,
    v.extinction_g,
    v.extinction_b,
  ] as const);
  const { shore_extinction_r: r, shore_extinction_g: g, shore_extinction_b: b } = v;
  let shoreExtinctionPerMeter = extinctionPerMeter;
  if (r !== undefined || g !== undefined || b !== undefined) {
    if (r === undefined || g === undefined || b === undefined) {
      throw new Error('Incomplete shore extinction for ' + design);
    }
    shoreExtinctionPerMeter = Object.freeze([r, g, b] as const);
  }
  return Object.freeze({
    preset: presetLabel(design),
    extinctionPerMeter,
    shoreExtinctionPerMeter,
    scatterAlbedo: Object.freeze([v.scatter_r, v.scatter_g, v.scatter_b] as const),
    fresnelF0: v.fresnel_f0,
    fresnelMax: v.fresnel_max,
    minSurfaceAlpha: v.min_surface_alpha,
    ggxRoughness: v.ggx_roughness,
    toksvigDistMeters: v.toksvig_dist_m,
    toksvigRoughnessGain: v.toksvig_roughness_gain,
    refractionStrength: v.refraction_strength,
    causticStrength: v.caustic_strength,
    foamStyle: v.foam_style,
    foamStrength: v.foam_strength,
    foamBandWidthM: v.foam_band_width_m,
    foamPersistenceS: v.foam_persistence_s,
    waveScale: v.wave_scale,
    choppiness: v.choppiness,
    flowSpeedScale: v.flow_speed_scale,
    clarity: v.clarity,
  });
};

const bindWaterRules = (
  valid: ReadonlySet<string>,
  rules: Map<string, WaterPresetId>,
  entry: RecordEntry<'water_preset'>,
  preset: WaterPresetId,
): void => {
  for (const key of entry.value.derive) {
    const [kind, biome, setting, extra] = key.split('__');
    if (
      !kind ||
      !isBodyKind(kind) ||
      !biome ||
      !valid.has(biome) ||
      !setting ||
      !VALID_SETTINGS.has(setting) ||
      extra !== undefined
    ) {
      failWorld(entry.file, ZERO_SPAN, 'water rule <kind>__<biome|climate|any>__<setting>', key);
    }
    if (rules.has(key)) failWorld(entry.file, ZERO_SPAN, 'unique water rule', key);
    rules.set(key, preset);
  }
};

/** Resolves the implicit `std/core/water/presets` module into presets + derivation rules. */
export const resolveWorldWaterModule = (
  entryPath: string,
  readSource: (path: string) => string | undefined,
  workspace?: RecordScope,
): { readonly water: ResolvedWorldWaterLibrary; readonly modulePath: string } => {
  const { scope, modulePath } = presetScope('water', entryPath, readSource, workspace);
  const entries = scope.records;
  const valid = new Set([
    'any',
    ...entries.all('biome').map((b) => b.id),
    ...entries.all('climate_profile').map((c) => c.value.label),
  ]);
  const rules = new Map<string, WaterPresetId>();
  const presets = Object.create(null) as Record<string, WaterPresetFields>;
  for (const entry of entries.all('water_preset')) {
    const row = projectWater(entry);
    presets[row.preset] = row;
    if (entry.file === modulePath) bindWaterRules(valid, rules, entry, row.preset);
  }
  if (!rules.size) {
    return failWorld(modulePath, ZERO_SPAN, 'exported water derivation rules', 'missing');
  }
  return {
    modulePath,
    water: Object.freeze({
      select(id: string, file: string) {
        if (Object.hasOwn(presets, id)) return presets[id]!;
        if (id.indexOf('.') < 0) {
          return failWorld(file, ZERO_SPAN, 'water preset', id, Object.keys(presets));
        }
        return presets[presetLabel(entries.get('water_preset', { file, id }).id)]!;
      },
      presets: Object.freeze(presets),
      rules,
    }),
  };
};

const round4 = (v: number): number => Math.round(v * 10000) / 10000;

const sampleGridEnv = (
  hf: WorldHeightfield,
  x: number,
  z: number,
): { readonly biome: WorldBiomeId; readonly climate: WorldClimate } => {
  const half = hf.size * 0.5;
  const gx = Math.max(0, Math.min(hf.gridSize - 1, Math.round((x + half) / hf.cellSize)));
  const gz = Math.max(0, Math.min(hf.gridSize - 1, Math.round((z + half) / hf.cellSize)));
  const idx = gz * hf.gridSize + gx;
  const climate = hf.climateProfiles[hf.climates[idx]!]!;
  let index = hf.biomes[idx]!;
  if (index === climate.channel) {
    for (const [dx, dz] of [
      [2, 0],
      [-2, 0],
      [0, 2],
      [0, -2],
    ] as const) {
      const nx = Math.max(0, Math.min(hf.gridSize - 1, gx + dx));
      const nz = Math.max(0, Math.min(hf.gridSize - 1, gz + dz));
      const candidate = hf.biomes[nz * hf.gridSize + nx]!;
      if (candidate !== climate.channel) {
        index = candidate;
        break;
      }
    }
  }
  return { biome: hf.biomeProfiles[index]!.id, climate: climate.label };
};

const nearSettlement = (settlements: readonly WorldCompiledSettlement[], x: number, z: number) =>
  settlements.some((s) => Math.hypot(x - s.at[0], z - s.at[1]) <= s.radius + 8);

const lookupRulePreset = (
  rules: ReadonlyMap<string, WaterPresetId>,
  kind: WaterBodyKind,
  biome: WorldBiomeId,
  climate: WorldClimate,
  setting: WaterSetting,
): WaterPresetId => {
  const keys: readonly [WaterBiomeMatch, WaterSetting][] = [
    [biome, setting],
    [biome, 'any'],
    [climate, setting],
    [climate, 'any'],
    ['any', setting],
    ['any', 'any'],
  ];
  for (const [b, s] of keys) {
    const hit = rules.get(`${kind}__${b}__${s}`);
    if (hit) return hit;
  }
  throw new Error('Missing water derivation rule for ' + kind);
};

const scaleExtinction = (
  extinction: WaterPresetFields['extinctionPerMeter'],
  baseClarity: number,
  clarity: number | undefined,
): WaterPresetFields['extinctionPerMeter'] => {
  if (clarity === undefined || clarity === baseClarity) return extinction;
  const scale = (1.15 - clarity) / (1.15 - baseClarity);
  return [
    round4(extinction[0] * scale),
    round4(extinction[1] * scale),
    round4(extinction[2] * scale),
  ];
};

const bindWaterOverride = (
  lib: ResolvedWorldWaterLibrary,
  file: string,
  ov: WorldWaterOverrideSpec,
) => {
  const preset = ov.preset ? lib.select(ov.preset, file) : undefined;
  return (base: WaterPresetFields): WaterPresetFields => {
    const src = preset ?? base;
    return {
      ...src,
      extinctionPerMeter: scaleExtinction(src.extinctionPerMeter, src.clarity, ov.clarity),
      shoreExtinctionPerMeter: scaleExtinction(
        src.shoreExtinctionPerMeter,
        src.clarity,
        ov.clarity,
      ),
      clarity: ov.clarity ?? src.clarity,
      refractionStrength: ov.refractionStrength ?? src.refractionStrength,
      causticStrength: ov.causticStrength ?? src.causticStrength,
      ggxRoughness: ov.ggxRoughness ?? src.ggxRoughness,
      minSurfaceAlpha: ov.minSurfaceAlpha ?? src.minSurfaceAlpha,
      foamStyle: ov.foamStyle ?? src.foamStyle,
      foamStrength: ov.foamStrength ?? src.foamStrength,
      foamBandWidthM: ov.foamBandWidthM ?? src.foamBandWidthM,
      foamPersistenceS: ov.foamPersistenceS ?? src.foamPersistenceS,
      waveScale: ov.waveScale ?? src.waveScale,
      choppiness: ov.choppiness ?? src.choppiness,
      flowSpeedScale: ov.flowSpeedScale ?? src.flowSpeedScale,
    };
  };
};

interface WaterBodyCandidate {
  readonly id: string;
  readonly kind: WaterBodyKind;
  readonly biome: WorldBiomeId;
  readonly climate: WorldClimate;
  readonly setting: WaterSetting;
}

const collectOceanCandidate = (
  source: WorldSourceUnit,
  env: WaterResolveEnv,
): WaterBodyCandidate | null => {
  const { heightfield: hf, settlements } = env;
  let hasOceanCell = source.terrain.edge === 'ocean';
  if (!hasOceanCell) {
    for (let i = 0; i < hf.heights.length; i += 1) {
      if (hf.heights[i]! < hf.seaLevel - 0.05 && hf.waterLevel[i]! >= hf.seaLevel - 0.05) {
        hasOceanCell = true;
        break;
      }
    }
  }
  if (!hasOceanCell) return null;
  const primary = hf.climateProfiles[hf.primaryClimate]!;
  const coastalSettle = settlements.some((s) => s.padElevation <= hf.seaLevel + 6);
  return {
    id: 'sea',
    kind: 'ocean',
    biome:
      hf.biomeProfiles[coastalSettle ? (primary.shore ?? primary.submerged) : primary.submerged]!
        .id,
    climate: source.regions[0]?.climate ?? primary.label,
    setting: coastalSettle ? 'settlement' : 'wild',
  };
};

const collectHydroCandidates = (
  source: WorldSourceUnit,
  env: WaterResolveEnv,
): WaterBodyCandidate[] => {
  const settingAt = (x: number, z: number): WaterSetting =>
    nearSettlement(env.settlements, x, z) ? 'settlement' : 'wild';
  const ocean = collectOceanCandidate(source, env);
  const rivers: WaterBodyCandidate[] = env.rivers.map((r) => {
    const mid = r.points[Math.floor(r.points.length / 2)] ?? [0, 0, 0];
    return {
      id: r.id,
      kind: r.width <= 4 ? 'stream' : 'river',
      ...sampleGridEnv(env.heightfield, mid[0], mid[2]),
      setting: r.points.some((p) => nearSettlement(env.settlements, p[0], p[2]))
        ? 'settlement'
        : 'wild',
    };
  });
  const lakes: WaterBodyCandidate[] = env.lakes.map((l) => ({
    id: l.id,
    kind: l.radius <= 14 || l.cellCount <= 120 ? 'pond' : 'lake',
    ...sampleGridEnv(env.heightfield, l.center[0], l.center[1]),
    setting: settingAt(l.center[0], l.center[1]),
  }));
  const falls: WaterBodyCandidate[] = env.waterfalls.map((wf) => ({
    id: wf.id,
    kind: 'waterfall',
    ...sampleGridEnv(env.heightfield, wf.top[0], wf.top[2]),
    setting: settingAt(wf.top[0], wf.top[2]),
  }));
  const centers: WaterBodyCandidate[] = [];
  for (const s of source.settlements) {
    const kind = s.village?.center;
    if (!kind || !isBodyKind(kind)) continue;
    centers.push({
      id: kind + '_' + s.name,
      kind,
      ...sampleGridEnv(env.heightfield, s.at[0], s.at[1]),
      setting: 'settlement',
    });
  }
  return [...(ocean ? [ocean] : []), ...rivers, ...lakes, ...falls, ...centers];
};

/** Resolves every water body in a world through derivation rules -> world block -> body block. */
export const resolveWorldWaterBodies = (
  source: WorldSourceUnit,
  env: WaterResolveEnv,
  lib: ResolvedWorldWaterLibrary,
  file = source.id,
): readonly ResolvedWater[] => {
  const world = source.water && bindWaterOverride(lib, file, source.water);
  const bodyOverrides = new Map(
    source.waterBodies?.map((ov) => [ov.bodyId, bindWaterOverride(lib, file, ov)]),
  );
  const resolved: ResolvedWater[] = collectHydroCandidates(source, env).map((c) => {
    const base = lib.presets[lookupRulePreset(lib.rules, c.kind, c.biome, c.climate, c.setting)];
    const afterWorld = world ? world(base) : base;
    const finalFields = bodyOverrides.get(c.id)?.(afterWorld) ?? afterWorld;
    return Object.freeze({
      id: c.id,
      kind: c.kind,
      ...finalFields,
      godRayStrength: WORLD_WATER_DEFAULT_SETTINGS.godRayStrength,
      underwaterClarity: WORLD_WATER_DEFAULT_SETTINGS.underwaterClarity,
    });
  });
  resolved.sort((a, b) => compareText(a.id, b.id));
  return Object.freeze(resolved);
};

/** Detects pure geometric waterfalls plus coupled cenote skylight waterfall plunges. */
export const detectWaterfalls = (
  rivers: readonly WorldRiver[],
  caves: readonly WorldCompiledCave[] = [],
  waterLevel?: Float32Array,
  gridSize = 0,
  size = 0,
): readonly WorldWaterfall[] => {
  const out: WorldWaterfall[] = [];
  for (const r of rivers) {
    let lastIdx = -6;
    for (let i = 0; i + 2 < r.points.length; i += 1) {
      if (i - lastIdx < 5) continue;
      const [top, bot] = [r.points[i]!, r.points[Math.min(r.points.length - 1, i + 3)]!];
      const drop = top[1] - bot[1];
      const horiz = Math.hypot(bot[0] - top[0], bot[2] - top[2]);
      if (drop >= 4 && horiz <= Math.max(8, drop * 1.6)) {
        lastIdx = i;
        const len = Math.max(1e-4, horiz);
        out.push({
          id: `${r.id}_fall_${out.length + 1}`,
          riverId: r.id,
          top,
          bottom: bot,
          width: r.width,
          drop,
          direction: [(bot[0] - top[0]) / len, (bot[2] - top[2]) / len],
        });
      }
    }
  }
  if (waterLevel && gridSize > 0 && size > 0 && caves.length > 0) {
    out.push(...detectCenoteWaterfalls(caves, rivers, waterLevel, gridSize, size));
  }
  return out;
};
