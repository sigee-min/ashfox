import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldHydrologySpec, WorldTerrainEdge } from '../../project/world/contract';
import type { WorldCompiledCave, WorldLake, WorldRiver, WorldWaterfall } from './contract';
import { BLOCKED_RECEIVER, buildOceanMask, computeFlowAccum, priorityFloodFill } from './hydroFlow';
import { carveTerminusPond, extractLakes, lakeWorkspace, type LakeSeed } from './hydroLakes';
import { detectCenoteWaterfalls } from './subExtras';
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

export interface WorldHydrologyResult {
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

const CLAIM_WORDS = 32; // 1024 bits per sparse page
const CLAIM_SHIFT = 10;

const hasClaimed = (claimed: Map<number, Uint32Array>, idx: number): boolean => {
  const page = claimed.get(idx >>> CLAIM_SHIFT);
  return page !== undefined && ((page[(idx >>> 5) & (CLAIM_WORDS - 1)]! >>> (idx & 31)) & 1) === 1;
};

const setClaimed = (claimed: Map<number, Uint32Array>, idx: number): void => {
  const key = idx >>> CLAIM_SHIFT;
  let page = claimed.get(key);
  if (!page) {
    page = new Uint32Array(CLAIM_WORDS);
    claimed.set(key, page);
  }
  page[(idx >>> 5) & (CLAIM_WORDS - 1)]! |= 1 << (idx & 31);
};

interface RiverTraceCtx extends WaterRegion {
  hasChannel: boolean;
  readonly preCarveHeights: Float32Array;
  readonly flow: Float32Array;
  readonly downstream: Int32Array;
  readonly claimed: Map<number, Uint32Array>;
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

type RiverEnd =
  | {
      readonly kind: 'water' | 'confluence';
      readonly idx: number;
      readonly height: number;
    }
  | { readonly kind: 'edge' | 'flat' };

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

const riverTerminus = (cur: number, length: number, ctx: RiverTraceCtx): RiverEnd | null => {
  if (ctx.lakeMask[cur]) return { kind: 'water', idx: cur, height: ctx.heights[cur]! };
  if (hasSeaTerminus(cur, ctx)) return { kind: 'water', idx: cur, height: ctx.seaLevel };
  if (length > 4 && hasClaimed(ctx.claimed, cur))
    return { kind: 'confluence', idx: cur, height: ctx.heights[cur]! };
  return null;
};

const claimRiverBank = (idx: number, ctx: RiverTraceCtx) => {
  const { claimed, gridSize, lockedPads, waterLevel } = ctx;
  for (const offset of [0, -1, 1, -gridSize, gridSize]) {
    const bank = idx + offset;
    if (!lockedPads[bank] && waterLevel[bank]! > DRY_WATER_LEVEL) setClaimed(claimed, bank);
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

const riverStep = (cur: number, ctx: RiverTraceCtx): RiverStep => {
  const cx = cur % ctx.gridSize;
  const cz = (cur - cx) / ctx.gridSize;
  const flow = ctx.flow[cur]!;
  const radiusM = Math.max(
    ctx.cellSize * 1.45,
    riverWidthM(flow, ctx.highRelief) * (ctx.highRelief ? 0.72 : 0.7),
  );
  return {
    cx,
    cz,
    idx: cur,
    wx: gridWorldCoord(cx, ctx.gridSize, ctx.size),
    wz: gridWorldCoord(cz, ctx.gridSize, ctx.size),
    radiusM,
    carveDepth: riverCarveDepth(flow, ctx.highRelief),
    bankCap: measureStepBankCap(ctx, cx, cz, radiusM),
    preH: ctx.preCarveHeights[cur]!,
  };
};

const carveRiver = (
  channel: readonly number[],
  end: RiverEnd,
  id: string,
  ctx: RiverTraceCtx,
): WorldRiver => {
  let maxFlow = 0;
  const steps = channel.map((idx) => {
    maxFlow = Math.max(maxFlow, ctx.flow[idx]!);
    return riverStep(idx, ctx);
  });
  if (!('idx' in end) && ctx.edge === 'landlocked') {
    carveTerminusPond(
      channel[channel.length - 1]!,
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
    claimRiverBank(s.idx, ctx);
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
  const channel: number[] = [];
  for (let i = 0; i < sources.length && state.rivers.length < state.maxRivers; i += 1) {
    const startIdx = sources[i]!;
    const sx = startIdx % ctx.gridSize;
    const sz = (startIdx - sx) / ctx.gridSize;
    const busy =
      hasClaimed(ctx.claimed, startIdx) ||
      state.picked.some(([px, pz]) => Math.hypot(px - sx, pz - sz) < minSep);
    if (busy) continue;
    const end = planRiverPath(startIdx, ctx, channel);
    if (!end || channel.length + Number(end.kind === 'water') < 6) continue;
    if (ctx.edge === 'ocean' && end.kind === 'flat') continue;
    if (ctx.edge === 'landlocked' && end.kind === 'edge' && channel.length < state.minEdgeRun)
      continue;
    state.picked.push([sx, sz]);
    state.rivers.push(carveRiver(channel, end, `river_${state.rivers.length + 1}`, ctx));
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
): WorldHydrologyResult => {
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
      ...computeFlowAccum(filled, moisture, lockedPads, gridSize),
      hasChannel: false,
      preCarveHeights,
      claimed: new Map<number, Uint32Array>(),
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
      const top = r.points[i]!;
      const bot = r.points[Math.min(r.points.length - 1, i + 3)]!;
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
