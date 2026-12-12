import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldHydrologySpec, WorldTerrainEdge } from '../../project/world/contract';
import type { WorldLake, WorldRiver } from './contract';
import { buildOceanMask, computeFlowAccum, priorityFloodFill } from './hydroFlow';
import { carveTerminusPond, extractLakes, lakeWorkspace, type LakeSeed } from './hydroLakes';
import { WATER_FLUSH_OFFSET as FLUSH_OFFSET, DRY_WATER_LEVEL } from './waterSurface';
import { gridWorldCoord } from './noise';
import {
  type WaterRegion,
  buildPoolAndDropProfile,
  containRivers,
  containLakes,
  measureStepBankCap,
  type RiverStep,
} from './hydrologyProfile';

interface HydrologyResult {
  readonly lakes: readonly WorldLake[];
  readonly rivers: readonly WorldRiver[];
  readonly lakeMask: Uint8Array;
  readonly oceanMask: Uint8Array;
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
}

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
    const minWater = ctx.edge === 'ocean' ? ctx.seaLevel + FLUSH_OFFSET : DRY_WATER_LEVEL;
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

interface RiverTraceCtx extends WaterRegion {
  hasChannel: boolean;
  readonly preCarveHeights: Float32Array;
  readonly flow: Float32Array;
  readonly downstream: Int32Array;
  readonly claimed: Uint16Array;
  readonly lakes: LakeSeed[];
  readonly size: number;
  readonly seaLevel: number;
  readonly edge: WorldTerrainEdge;
  readonly highRelief: boolean;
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
  stepCount: number,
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
  if (owner > 0 && owner !== riverNum && stepCount > 4) {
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

const riverWidthM = (flow: number, highRelief: boolean): number => {
  const s = Math.sqrt(flow);
  return highRelief ? Math.min(5.6, 1.3 + s * 0.13) : Math.min(3.4, 1.2 + s * 0.09);
};

const riverCarveDepth = (flow: number, highRelief: boolean): number => {
  const s = Math.sqrt(flow);
  return highRelief ? Math.min(3.8, 0.9 + s * 0.085) : Math.min(2.4, 0.8 + s * 0.06);
};

const traceRiverLoop = (
  startIdx: number,
  riverNum: number,
  ctx: RiverTraceCtx,
  steps: RiverStep[],
  tailPoints: [number, number, number][],
): number => {
  let cur = startIdx;
  let maxFlow = ctx.flow[cur]!;
  for (let step = 0; step < ctx.gridSize * 2 && cur >= 0; step += 1) {
    const cx = cur % ctx.gridSize;
    const cz = (cur - cx) / ctx.gridSize;
    const [wx, wz] = [
      gridWorldCoord(cx, ctx.gridSize, ctx.size),
      gridWorldCoord(cz, ctx.gridSize, ctx.size),
    ];
    if (ctx.lakeMask[cur]) {
      tailPoints.push([wx, ctx.heights[cur]!, wz]);
      break;
    }
    if (hasSeaTerminus(cur, ctx)) {
      tailPoints.push([wx, ctx.seaLevel, wz]);
      break;
    }
    const flow = ctx.flow[cur]!;
    const carveDepth = riverCarveDepth(flow, ctx.highRelief);
    const radiusM = Math.max(
      ctx.cellSize * 1.45,
      riverWidthM(flow, ctx.highRelief) * (ctx.highRelief ? 0.72 : 0.7),
    );
    steps.push({
      cx,
      cz,
      idx: cur,
      wx,
      wz,
      radiusM,
      carveDepth,
      bankCap: measureStepBankCap(ctx, cx, cz, radiusM),
      preH: ctx.preCarveHeights[cur]!,
    });
    maxFlow = Math.max(maxFlow, flow);
    const next = finishRiverStep(cur, riverNum, maxFlow, steps.length, tailPoints, ctx);
    claimRiverBank(cur, riverNum, ctx.claimed, ctx.gridSize);
    cur = next;
  }
  return maxFlow;
};

const traceSingleRiver = (
  startIdx: number,
  riverNum: number,
  id: string,
  ctx: RiverTraceCtx,
): WorldRiver | null => {
  const steps: RiverStep[] = [];
  const tailPoints: [number, number, number][] = [];
  const maxFlow = traceRiverLoop(startIdx, riverNum, ctx, steps, tailPoints);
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
    points.push([s.wx, ctx.heights[s.idx]!, s.wz]);
  }
  points.push(...tailPoints);
  return points.length >= 6
    ? { id, points, maxFlow, width: riverWidthM(maxFlow, ctx.highRelief) }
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
  if (ctx.hasChannel) containRivers(ctx);
  return state.rivers;
};

const alignRiverPoints = (
  region: WaterRegion,
  size: number,
  rawRivers: readonly WorldRiver[],
): WorldRiver[] => {
  const { heights, gridSize } = region;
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
): HydrologyResult => {
  const count = gridSize * gridSize;

  const oceanMask =
    edge === 'ocean' ? buildOceanMask(heights, gridSize, seaLevel) : new Uint8Array(count);
  const [riverMask, lakeMask] = [new Float32Array(count), new Uint8Array(count)];
  const waterLevel = new Float32Array(count).fill(DRY_WATER_LEVEL);
  for (let i = 0; i < count; i += 1) {
    if (heights[i]! <= seaLevel && !lockedPads[i]) waterLevel[i] = seaLevel + FLUSH_OFFSET;
  }
  const masks = { riverMask, waterLevel, lakeMask, oceanMask };
  if (spec.lakes <= 0 && spec.rivers <= 0) return { ...masks, lakes: [], rivers: [] };
  const region = { ...masks, heights, lockedPads, gridSize, cellSize };
  const preCarveHeights = spec.rivers > 0 ? new Float32Array(heights) : null;
  const filled = priorityFloodFill(heights, gridSize);
  const work = spec.lakes > 0 ? lakeWorkspace(count) : null;
  const seeds = work ? extractLakes(region, filled, size, seaLevel, spec.lakes, work) : [];
  let rivers: WorldRiver[] = [];
  if (preCarveHeights) {
    const ctx: RiverTraceCtx = {
      ...region,
      ...computeFlowAccum(filled, moisture, gridSize),
      hasChannel: false,
      preCarveHeights,
      claimed: new Uint16Array(count),
      lakes: seeds,
      size,
      seaLevel,
      edge,
      highRelief: resolveHydrologyHighRelief(preCarveHeights, highReliefOverride),
    };
    rivers = traceRivers(ctx, spec.rivers);
  }
  if (seeds.length) containLakes(region, work ?? lakeWorkspace(count));
  if (rivers.length) rivers = alignRiverPoints(region, size, rivers);
  const lakes = seeds.map(({ lake: { id, center, radius, cellCount }, member }) => ({
    id,
    center,
    radius,
    waterLevel: waterLevel[member]!,
    cellCount,
  }));
  return { ...masks, lakes, rivers };
};
