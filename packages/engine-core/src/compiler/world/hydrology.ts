import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldHydrologySpec, WorldTerrainEdge } from '../../project/world/contract';
import type { WorldLake, WorldRiver } from './contract';
import { buildOceanMask, computeFlowAccum, priorityFloodFill } from './hydroFlow';
import { carveTerminusPond, extractLakes } from './hydroLakes';
import { gridWorldCoord } from './noise';

interface HydrologyResult {
  readonly lakes: readonly WorldLake[];
  readonly rivers: readonly WorldRiver[];
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
}

const channelDropFactor = (t: number): number => {
  if (t >= 0.38) return 0.86 + 0.14 * ((t - 0.38) / 0.62);
  if (t >= 0.22) return 0.74 + 0.12 * ((t - 0.22) / 0.16);
  const u = t / 0.22;
  return 0.28 * u * u * (3 - 2 * u);
};

const stampRiverCell = (
  ctx: RiverTraceCtx,
  nIdx: number,
  distM: number,
  maxDist: number,
  baseCenterH: number,
  carveDepth: number,
  isPool = false,
): void => {
  if (ctx.lockedPads[nIdx] || ctx.lakeMask[nIdx] || ctx.oceanMask[nIdx]) return;
  const t = 1 - clamp01(distM / maxDist);
  const preH = ctx.preCarveHeights[nIdx]!;
  const drop = carveDepth * channelDropFactor(t);
  const carved = Math.max(
    preH - carveDepth * 1.8,
    Math.min(preH - drop * 0.75, baseCenterH - drop),
  );
  if (ctx.heights[nIdx]! > carved) ctx.heights[nIdx] = carved;
  const maskVal = isPool && t >= 0.22 ? Math.max(0.35, t) : t;
  if (maskVal > ctx.riverMask[nIdx]!) ctx.riverMask[nIdx] = maskVal;
  if (t >= 0.22) {
    const qBed = Math.round(ctx.heights[nIdx]!);
    const bankCeiling = Math.min(baseCenterH, preH) - 0.45;
    const minWater = ctx.edge === 'ocean' ? ctx.seaLevel + 0.35 : -1e6;
    const wLvl = Math.max(minWater, qBed + 0.75, Math.min(bankCeiling, ctx.heights[nIdx]! + 1.1));
    if (wLvl > ctx.waterLevel[nIdx]!) ctx.waterLevel[nIdx] = wLvl;
  }
};

const stampRiverDisc = (
  ctx: RiverTraceCtx,
  cx: number,
  cz: number,
  maxDist: number,
  carveDepth: number,
  isPool: boolean,
): void => {
  const radCells = Math.max(1, Math.ceil(maxDist / ctx.cellSize));
  const baseCenterH = ctx.preCarveHeights[cz * ctx.gridSize + cx]!;
  const [minZ, maxZ] = [Math.max(1, cz - radCells), Math.min(ctx.gridSize - 2, cz + radCells)];
  const [minX, maxX] = [Math.max(1, cx - radCells), Math.min(ctx.gridSize - 2, cx + radCells)];
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const [dz, rowBase] = [nz - cz, nz * ctx.gridSize];
    for (let nx = minX; nx <= maxX; nx += 1) {
      const distM = Math.hypot(nx - cx, dz) * ctx.cellSize;
      if (distM <= maxDist)
        stampRiverCell(ctx, rowBase + nx, distM, maxDist, baseCenterH, carveDepth, isPool);
    }
  }
};

const maybeCarvePlungePool = (
  ctx: RiverTraceCtx,
  cx: number,
  cz: number,
  curIdx: number,
  nextIdx: number,
  widthM: number,
  points: readonly (readonly [number, number, number])[],
  lastPoolStep: number,
  step: number,
): number => {
  if (step - lastPoolStep < 5 || points.length < 3) return lastPoolStep;
  const topY = points[Math.max(0, points.length - 4)]![1];
  const curPre = ctx.preCarveHeights[curIdx]!;
  if (topY - curPre < 3.2) return lastPoolStep;
  const nextPre = nextIdx >= 0 ? ctx.preCarveHeights[nextIdx]! : curPre;
  if (curPre - nextPre > 1.3 && nextIdx >= 0) return lastPoolStep;
  stampRiverDisc(ctx, cx, cz, Math.min(4.8, Math.max(2.6, widthM * 1.35)), 2.7, true);
  return step;
};

interface RiverTraceCtx {
  readonly preCarveHeights: Float32Array;
  readonly oceanMask: Uint8Array;
  readonly heights: Float32Array;
  readonly flow: Float32Array;
  readonly downstream: Int32Array;
  readonly claimed: Uint16Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly lakeMask: Uint8Array;
  readonly lockedPads: Uint8Array;
  readonly lakes: WorldLake[];
  readonly gridSize: number;
  readonly size: number;
  readonly cellSize: number;
  readonly seaLevel: number;
  readonly edge: WorldTerrainEdge;
}

const isGridBorder = (idx: number, gridSize: number): boolean => {
  const x = idx % gridSize;
  const z = (idx - x) / gridSize;
  return x <= 1 || z <= 1 || x >= gridSize - 2 || z >= gridSize - 2;
};

const hasSeaTerminus = (cur: number, ctx: RiverTraceCtx): boolean =>
  ctx.edge === 'ocean' && (ctx.oceanMask[cur] === 1 || ctx.preCarveHeights[cur]! <= ctx.seaLevel);

const previewStepReason = (
  cur: number,
  steps: number,
  ctx: RiverTraceCtx,
): 'sea' | 'lake' | 'confluence' | 'edge' | 'flat' | null => {
  if (ctx.lakeMask[cur]) return 'lake';
  if (hasSeaTerminus(cur, ctx)) return 'sea';
  const next = ctx.downstream[cur]!;
  if (next < 0) return 'flat';
  if (isGridBorder(next, ctx.gridSize)) return 'edge';
  if (ctx.claimed[next]! > 0 && steps > 4) return 'confluence';
  return null;
};

const previewRiverPath = (startIdx: number, ctx: RiverTraceCtx) => {
  let cur = startIdx;
  let steps = 0;
  let endReason: 'sea' | 'lake' | 'confluence' | 'edge' | 'flat' = 'flat';
  while (steps < ctx.gridSize * 2 && cur >= 0) {
    steps += 1;
    const reason = previewStepReason(cur, steps, ctx);
    if (reason) {
      endReason = reason;
      break;
    }
    cur = ctx.downstream[cur]!;
  }
  return { steps, endReason };
};

const finishRiverStep = (
  cur: number,
  riverNum: number,
  maxFlow: number,
  points: [number, number, number][],
  ctx: RiverTraceCtx,
): number => {
  if (hasSeaTerminus(cur, ctx)) return -1;
  const next = ctx.downstream[cur]!;
  if (next < 0 || (ctx.edge === 'landlocked' && isGridBorder(next, ctx.gridSize))) {
    carveTerminusPond(
      cur,
      maxFlow,
      ctx.heights,
      ctx.waterLevel,
      ctx.lakeMask,
      ctx.lockedPads,
      ctx.lakes,
      ctx.gridSize,
      ctx.size,
      ctx.cellSize,
    );
    return -1;
  }
  if (ctx.edge === 'ocean' && isGridBorder(next, ctx.gridSize)) return -1;
  const owner = ctx.claimed[next]!;
  if (owner > 0 && owner !== riverNum && points.length > 4) {
    const nx = next % ctx.gridSize;
    const nz = (next - nx) / ctx.gridSize;
    points.push([
      gridWorldCoord(nx, ctx.gridSize, ctx.size),
      ctx.heights[next]!,
      gridWorldCoord(nz, ctx.gridSize, ctx.size),
    ]);
    return -1;
  }
  return next;
};

const claimRiverBank = (idx: number, riverNum: number, claimed: Uint16Array, gridSize: number) => {
  const cx = idx % gridSize;
  const cz = (idx - cx) / gridSize;
  claimed[idx] = riverNum;
  for (const d of [-1, 1]) {
    if (cx + d >= 0 && cx + d < gridSize && claimed[idx + d] === 0) claimed[idx + d] = riverNum;
    if (cz + d >= 0 && cz + d < gridSize && claimed[idx + d * gridSize] === 0)
      claimed[idx + d * gridSize] = riverNum;
  }
};

const traceSingleRiver = (
  startIdx: number,
  riverNum: number,
  id: string,
  ctx: RiverTraceCtx,
): WorldRiver | null => {
  const points: [number, number, number][] = [];
  let cur = startIdx;
  let maxFlow = ctx.flow[cur]!;
  let lastPoolStep = -10;
  for (let step = 0; step < ctx.gridSize * 2 && cur >= 0; step += 1) {
    const cx = cur % ctx.gridSize;
    const cz = (cur - cx) / ctx.gridSize;
    const [wx, wz] = [
      gridWorldCoord(cx, ctx.gridSize, ctx.size),
      gridWorldCoord(cz, ctx.gridSize, ctx.size),
    ];
    if (ctx.lakeMask[cur]) {
      points.push([wx, ctx.heights[cur]!, wz]);
      break;
    }
    if (hasSeaTerminus(cur, ctx)) {
      points.push([wx, ctx.seaLevel, wz]);
      break;
    }
    const sqrtFlow = Math.sqrt(ctx.flow[cur]!);
    const widthM = Math.min(3.8, Math.max(2.0, 1.7 + sqrtFlow * 0.1));
    const carveDepth = Math.min(3.0, Math.max(1.5, 1.45 + sqrtFlow * 0.08));
    stampRiverDisc(ctx, cx, cz, Math.max(ctx.cellSize * 1.55, widthM * 0.72), carveDepth, false);
    points.push([wx, ctx.heights[cur]!, wz]);
    maxFlow = Math.max(maxFlow, ctx.flow[cur]!);
    const next = finishRiverStep(cur, riverNum, maxFlow, points, ctx);
    lastPoolStep = maybeCarvePlungePool(ctx, cx, cz, cur, next, widthM, points, lastPoolStep, step);
    claimRiverBank(cur, riverNum, ctx.claimed, ctx.gridSize);
    if (next < 0) break;
    cur = next;
  }
  return points.length >= 6
    ? {
        id,
        points,
        maxFlow,
        width: Math.min(3.8, 1.7 + Math.sqrt(maxFlow) * 0.1),
      }
    : null;
};

const collectRiverSources = (ctx: RiverTraceCtx): number[] => {
  const count = ctx.gridSize * ctx.gridSize;
  const minFlow = Math.max(18, ctx.gridSize * 0.42);
  const sources: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const ok = !ctx.lakeMask[i] && !ctx.lockedPads[i] && ctx.heights[i]! > ctx.seaLevel + 6;
    if (ok && ctx.flow[i]! >= minFlow && ctx.downstream[i]! >= 0) sources.push(i);
  }
  sources.sort((a, b) => ctx.heights[b]! - ctx.heights[a]! || ctx.flow[b]! - ctx.flow[a]! || a - b);
  return sources;
};

interface PickState {
  readonly maxRivers: number;
  readonly minEdgeRun: number;
  readonly picked: [number, number][];
  readonly rivers: WorldRiver[];
}

const pickRiversPass = (
  sources: readonly number[],
  ctx: RiverTraceCtx,
  minSep: number,
  state: PickState,
): void => {
  for (let i = 0; i < sources.length && state.rivers.length < state.maxRivers; i += 1) {
    const startIdx = sources[i]!;
    const sx = startIdx % ctx.gridSize;
    const sz = (startIdx - sx) / ctx.gridSize;
    const busy =
      ctx.claimed[startIdx]! > 0 ||
      state.picked.some(([px, pz]) => Math.hypot(px - sx, pz - sz) < minSep);
    if (busy) continue;
    const p = previewRiverPath(startIdx, ctx);
    const usable =
      p.steps >= 6 &&
      (ctx.edge === 'ocean'
        ? p.endReason !== 'flat'
        : !(p.endReason === 'edge' && p.steps < state.minEdgeRun));
    if (!usable) continue;
    const river = traceSingleRiver(
      startIdx,
      state.rivers.length + 1,
      `river_${state.rivers.length + 1}`,
      ctx,
    );
    if (river) {
      state.picked.push([sx, sz]);
      state.rivers.push(river);
    }
  }
};

const traceRivers = (ctx: RiverTraceCtx, riverTarget: number): WorldRiver[] => {
  if (riverTarget <= 0) return [];
  const sources = collectRiverSources(ctx);
  const state: PickState = {
    maxRivers: Math.max(1, Math.round(riverTarget)),
    minEdgeRun: Math.max(24, Math.floor(ctx.gridSize * 0.22)),
    picked: [],
    rivers: [],
  };
  pickRiversPass(sources, ctx, Math.max(10, Math.floor(ctx.gridSize / 4)), state);
  if (state.rivers.length < state.maxRivers) {
    pickRiversPass(sources, ctx, Math.max(6, Math.floor(ctx.gridSize / 8)), state);
  }
  return state.rivers;
};

const minDryBankCap = (idx: number, ctx: RiverTraceCtx): number => {
  const { heights, waterLevel, riverMask, lakeMask, oceanMask, gridSize } = ctx;
  const x = idx % gridSize;
  const z = (idx - x) / gridSize;
  let cap = Infinity;
  const check = (ni: number) => {
    const dry = !lakeMask[ni] && !oceanMask[ni] && riverMask[ni]! < 0.22;
    if (dry && waterLevel[ni]! <= Math.round(heights[ni]!) + 0.05) {
      cap = Math.min(cap, Math.round(heights[ni]!) - 0.4);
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

const containWaterRegion = (
  ctx: RiverTraceCtx,
  passes: number,
  inRegion: (i: number) => boolean,
  canShare: (a: number, b: number) => boolean,
): void => {
  const { heights, waterLevel, lockedPads, gridSize } = ctx;
  const count = heights.length;
  const caps = new Float32Array(count).fill(Infinity);
  for (let i = 0; i < count; i += 1) {
    if (inRegion(i) && !lockedPads[i]) caps[i] = minDryBankCap(i, ctx);
  }
  relaxRegionCaps(caps, gridSize, passes, inRegion, canShare);
  for (let i = 0; i < count; i += 1) {
    if (!inRegion(i) || lockedPads[i]) continue;
    if (caps[i]! < Infinity && waterLevel[i]! > caps[i]!) waterLevel[i] = caps[i]!;
    if (waterLevel[i]! < Math.round(heights[i]!) + 0.55) {
      heights[i] = Math.min(heights[i]!, Math.floor(waterLevel[i]! - 0.75));
    }
  }
};

const finalizeHydrology = (ctx: RiverTraceCtx, rawRivers: readonly WorldRiver[]): WorldRiver[] => {
  const {
    heights,
    waterLevel,
    lockedPads,
    oceanMask,
    riverMask,
    lakeMask,
    gridSize,
    seaLevel,
    size,
  } = ctx;
  if (ctx.edge === 'ocean') {
    for (let i = 0; i < heights.length; i += 1) {
      if (
        !lockedPads[i] &&
        !oceanMask[i] &&
        waterLevel[i]! <= heights[i]! + 0.05 &&
        Math.round(heights[i]!) <= seaLevel
      ) {
        heights[i] = seaLevel + 0.51;
      }
    }
  }
  const sameBank = (a: number, b: number) =>
    Math.abs(ctx.preCarveHeights[a]! - ctx.preCarveHeights[b]!) <= 0.65;
  containWaterRegion(
    ctx,
    4,
    (i) => riverMask[i]! >= 0.22 && !lakeMask[i] && !oceanMask[i],
    sameBank,
  );
  containWaterRegion(
    ctx,
    6,
    (i) => lakeMask[i] === 1,
    () => true,
  );
  const [half, cell] = [size * 0.5, size / (gridSize - 1)];
  return rawRivers.map((r) => ({
    ...r,
    points: r.points.map(([wx, wy, wz]) => {
      const gx = Math.max(0, Math.min(gridSize - 1, Math.round((wx + half) / cell)));
      const gz = Math.max(0, Math.min(gridSize - 1, Math.round((wz + half) / cell)));
      return [wx, Math.min(wy, heights[gz * gridSize + gx]!), wz] as const;
    }),
  }));
};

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
): HydrologyResult => {
  const count = gridSize * gridSize;
  const preCarveHeights = new Float32Array(heights);
  const oceanMask =
    edge === 'ocean' ? buildOceanMask(preCarveHeights, gridSize, seaLevel) : new Uint8Array(count);
  const [riverMask, lakeMask] = [new Float32Array(count), new Uint8Array(count)];
  const waterLevel = new Float32Array(count).fill(-1e6);
  for (let i = 0; i < count; i += 1) {
    if (heights[i]! <= seaLevel && !lockedPads[i]) waterLevel[i] = seaLevel + 0.35;
  }
  const filled = priorityFloodFill(heights, gridSize);
  const { flow, downstream } = computeFlowAccum(filled, moisture, gridSize);
  const lakes = extractLakes(
    heights,
    filled,
    waterLevel,
    lakeMask,
    gridSize,
    size,
    cellSize,
    seaLevel,
    spec.lakes,
  );
  const ctx: RiverTraceCtx = {
    preCarveHeights,
    oceanMask,
    heights,
    flow,
    downstream,
    claimed: new Uint16Array(count),
    riverMask,
    waterLevel,
    lakeMask,
    lockedPads,
    lakes,
    gridSize,
    size,
    cellSize,
    seaLevel,
    edge,
  };
  const rivers = finalizeHydrology(ctx, traceRivers(ctx, spec.rivers));
  return { lakes, rivers, riverMask, waterLevel };
};
