import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldHydrologySpec, WorldTerrainEdge } from '../../project/world/contract';
import type { WorldLake, WorldRiver } from './contract';
import { buildOceanMask, computeFlowAccum, priorityFloodFill } from './hydroFlow';
import { carveTerminusPond, extractLakes } from './hydroLakes';
import { gridWorldCoord } from './noise';

export interface HydrologyResult {
  readonly lakes: readonly WorldLake[];
  readonly rivers: readonly WorldRiver[];
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly flowAccum: Float32Array;
}

const stampRiverCell = (
  ctx: RiverTraceCtx,
  nIdx: number,
  distM: number,
  maxDist: number,
  baseCenterH: number,
  carveDepth: number,
): void => {
  if (ctx.lockedPads[nIdx] || ctx.lakeMask[nIdx] || ctx.oceanMask[nIdx]) return;
  const t = 1 - clamp01(distM / maxDist);
  const preH = ctx.preCarveHeights[nIdx]!;
  const carved = Math.max(preH - carveDepth * 1.6, baseCenterH - carveDepth * t);
  if (ctx.heights[nIdx]! > carved) ctx.heights[nIdx] = carved;
  if (t > ctx.riverMask[nIdx]!) ctx.riverMask[nIdx] = t;
  if (t >= 0.22) {
    const qBed = Math.round(ctx.heights[nIdx]!);
    const minWater = ctx.edge === 'ocean' ? ctx.seaLevel + 0.35 : -1e6;
    const wLvl = Math.max(minWater, Math.floor(ctx.heights[nIdx]!) + 0.85, qBed + 0.75);
    if (wLvl > ctx.waterLevel[nIdx]!) ctx.waterLevel[nIdx] = wLvl;
  }
};

const stampRiverChannel = (
  ctx: RiverTraceCtx,
  cx: number,
  cz: number,
  widthM: number,
  carveDepth: number,
): void => {
  const maxDist = Math.max(ctx.cellSize * 1.45, widthM * 0.7);
  const radCells = Math.max(1, Math.ceil(maxDist / ctx.cellSize));
  const baseCenterH = ctx.preCarveHeights[cz * ctx.gridSize + cx]!;
  const minZ = Math.max(1, cz - radCells);
  const maxZ = Math.min(ctx.gridSize - 2, cz + radCells);
  const minX = Math.max(1, cx - radCells);
  const maxX = Math.min(ctx.gridSize - 2, cx + radCells);
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const dz = nz - cz;
    const rowBase = nz * ctx.gridSize;
    for (let nx = minX; nx <= maxX; nx += 1) {
      const distM = Math.hypot(nx - cx, dz) * ctx.cellSize;
      if (distM <= maxDist)
        stampRiverCell(ctx, rowBase + nx, distM, maxDist, baseCenterH, carveDepth);
    }
  }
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

const isConfluenceCell = (
  idx: number,
  riverNum: number,
  steps: number,
  ctx: RiverTraceCtx,
): boolean => {
  const owner = ctx.claimed[idx]!;
  return owner > 0 && owner !== riverNum && steps > 4;
};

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
  const hitsLandlockedEnd =
    next < 0 || (ctx.edge === 'landlocked' && isGridBorder(next, ctx.gridSize));
  if (hitsLandlockedEnd) {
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
  if (isConfluenceCell(next, riverNum, points.length, ctx)) {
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

const claimRiverBank = (
  idx: number,
  riverNum: number,
  claimed: Uint16Array,
  gridSize: number,
): void => {
  const cx = idx % gridSize;
  const cz = (idx - cx) / gridSize;
  claimed[idx] = riverNum;
  for (const [dx, dz] of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ] as const) {
    const nx = cx + dx;
    const nz = cz + dz;
    if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
    const nIdx = nz * gridSize + nx;
    if (claimed[nIdx] === 0) claimed[nIdx] = riverNum;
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
  for (let step = 0; step < ctx.gridSize * 2 && cur >= 0; step += 1) {
    const cx = cur % ctx.gridSize;
    const cz = (cur - cx) / ctx.gridSize;
    const wx = gridWorldCoord(cx, ctx.gridSize, ctx.size);
    const wz = gridWorldCoord(cz, ctx.gridSize, ctx.size);
    if (ctx.lakeMask[cur]) {
      points.push([wx, ctx.heights[cur]!, wz]);
      break;
    }
    if (hasSeaTerminus(cur, ctx)) {
      points.push([wx, ctx.seaLevel, wz]);
      break;
    }
    const sqrtFlow = Math.sqrt(ctx.flow[cur]!);
    stampRiverChannel(
      ctx,
      cx,
      cz,
      Math.min(3.4, 1.2 + sqrtFlow * 0.09),
      Math.min(2.4, 0.8 + sqrtFlow * 0.06),
    );
    points.push([wx, ctx.heights[cur]!, wz]);
    maxFlow = Math.max(maxFlow, ctx.flow[cur]!);
    const next = finishRiverStep(cur, riverNum, maxFlow, points, ctx);
    claimRiverBank(cur, riverNum, ctx.claimed, ctx.gridSize);
    if (next < 0) break;
    cur = next;
  }
  return points.length >= 6
    ? { id, points, maxFlow, width: Math.min(3.4, 1.2 + Math.sqrt(maxFlow) * 0.09) }
    : null;
};

const hasNearbyPickedSource = (
  px: Int32Array,
  pz: Int32Array,
  count: number,
  sx: number,
  sz: number,
  minSep: number,
): boolean => {
  for (let i = 0; i < count; i += 1) if (Math.hypot(px[i]! - sx, pz[i]! - sz) < minSep) return true;
  return false;
};

const collectRiverSources = (ctx: RiverTraceCtx): number[] => {
  const count = ctx.gridSize * ctx.gridSize;
  const minFlow = Math.max(18, ctx.gridSize * 0.42);
  const sources: number[] = [];
  for (let i = 0; i < count; i += 1) {
    if (
      !ctx.lakeMask[i] &&
      !ctx.lockedPads[i] &&
      ctx.heights[i]! > ctx.seaLevel + 6 &&
      ctx.flow[i]! >= minFlow &&
      ctx.downstream[i]! >= 0
    ) {
      sources.push(i);
    }
  }
  sources.sort((a, b) => ctx.heights[b]! - ctx.heights[a]! || ctx.flow[b]! - ctx.flow[a]! || a - b);
  return sources;
};

const isUsableRiverPreview = (
  startIdx: number,
  ctx: RiverTraceCtx,
  minEdgeRun: number,
): boolean => {
  const p = previewRiverPath(startIdx, ctx);
  if (p.steps < 6) return false;
  return ctx.edge === 'ocean'
    ? p.endReason !== 'flat'
    : !(p.endReason === 'edge' && p.steps < minEdgeRun);
};

const pickRiversPass = (
  sources: readonly number[],
  ctx: RiverTraceCtx,
  maxRivers: number,
  minSep: number,
  minEdgeRun: number,
  pickedX: Int32Array,
  pickedZ: Int32Array,
  pickedCountRef: { n: number },
  rivers: WorldRiver[],
): void => {
  for (let i = 0; i < sources.length && rivers.length < maxRivers; i += 1) {
    const startIdx = sources[i]!;
    const sx = startIdx % ctx.gridSize;
    const sz = (startIdx - sx) / ctx.gridSize;
    if (
      ctx.claimed[startIdx]! > 0 ||
      hasNearbyPickedSource(pickedX, pickedZ, pickedCountRef.n, sx, sz, minSep)
    )
      continue;
    if (!isUsableRiverPreview(startIdx, ctx, minEdgeRun)) continue;
    const river = traceSingleRiver(startIdx, rivers.length + 1, `river_${rivers.length + 1}`, ctx);
    if (river) {
      pickedX[pickedCountRef.n] = sx;
      pickedZ[pickedCountRef.n] = sz;
      pickedCountRef.n += 1;
      rivers.push(river);
    }
  }
};

const traceRivers = (ctx: RiverTraceCtx, riverTarget: number): WorldRiver[] => {
  if (riverTarget <= 0) return [];
  const sources = collectRiverSources(ctx);
  const maxRivers = Math.max(1, Math.round(riverTarget));
  const rivers: WorldRiver[] = [];
  const minEdgeRun = Math.max(24, Math.floor(ctx.gridSize * 0.22));
  const [pickedX, pickedZ, pickedCountRef] = [
    new Int32Array(maxRivers),
    new Int32Array(maxRivers),
    { n: 0 },
  ];
  pickRiversPass(
    sources,
    ctx,
    maxRivers,
    Math.max(10, Math.floor(ctx.gridSize / 4)),
    minEdgeRun,
    pickedX,
    pickedZ,
    pickedCountRef,
    rivers,
  );
  if (rivers.length < maxRivers) {
    pickRiversPass(
      sources,
      ctx,
      maxRivers,
      Math.max(6, Math.floor(ctx.gridSize / 8)),
      minEdgeRun,
      pickedX,
      pickedZ,
      pickedCountRef,
      rivers,
    );
  }
  return rivers;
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
  edge: WorldTerrainEdge = 'ocean',
  lockedPads: Uint8Array = new Uint8Array(gridSize * gridSize),
): HydrologyResult => {
  const count = gridSize * gridSize;
  const preCarveHeights = new Float32Array(heights);
  const oceanMask =
    edge === 'ocean' ? buildOceanMask(preCarveHeights, gridSize, seaLevel) : new Uint8Array(count);
  const riverMask = new Float32Array(count);
  const lakeMask = new Uint8Array(count);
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
  const rivers = traceRivers(
    {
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
    },
    spec.rivers,
  );
  return { lakes, rivers, riverMask, waterLevel, flowAccum: flow };
};
