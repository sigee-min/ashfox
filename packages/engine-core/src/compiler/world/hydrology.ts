import type { WorldHydrologySpec, WorldTerrainEdge } from '../../project/world/contract';
import type { WorldLake, WorldRiver } from './contract';
import { carveTerminusPond, extractLakes } from './hydroLakes';
import { MinHeap, sortOrderByHeightDesc } from './hydroSort';
import { clamp01, gridWorldCoord } from './noise';

export interface HydrologyResult {
  readonly lakes: readonly WorldLake[];
  readonly rivers: readonly WorldRiver[];
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly flowAccum: Float32Array;
}

const D8_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const D8_DZ = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);
const D8_DIST = new Float64Array([Math.SQRT2, 1, Math.SQRT2, 1, 1, Math.SQRT2, 1, Math.SQRT2]);

const seedBoundaryHeap = (
  heights: Float32Array,
  gridSize: number,
  visited: Uint8Array,
  heap: MinHeap,
): void => {
  for (let z = 0; z < gridSize; z += 1) {
    const rowBase = z * gridSize;
    for (let x = 0; x < gridSize; x += 1) {
      if (x > 0 && z > 0 && x < gridSize - 1 && z < gridSize - 1) continue;
      const idx = rowBase + x;
      visited[idx] = 1;
      heap.push(idx, heights[idx]!);
    }
  }
};

const priorityFloodFill = (heights: Float32Array, gridSize: number): Float32Array => {
  const count = gridSize * gridSize;
  const filled = new Float32Array(heights);
  const visited = new Uint8Array(count);
  const heap = new MinHeap(count);
  seedBoundaryHeap(heights, gridSize, visited, heap);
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

const computeFlowAccum = (
  filled: Float32Array,
  moisture: Float32Array,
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
    const cx = idx % gridSize;
    const cz = (idx - cx) / gridSize;
    if (cx === 0 || cz === 0 || cx === gridSize - 1 || cz === gridSize - 1) continue;
    const h = filled[idx]!;
    let bestSlope = 0;
    let bestIdx = -1;
    for (let d = 0; d < 8; d += 1) {
      const nIdx = (cz + D8_DZ[d]!) * gridSize + (cx + D8_DX[d]!);
      const slope = (h - filled[nIdx]!) / D8_DIST[d]!;
      if (slope > bestSlope) {
        bestSlope = slope;
        bestIdx = nIdx;
      }
    }
    if (bestIdx >= 0) {
      downstream[idx] = bestIdx;
      flow[bestIdx]! += flow[idx]!;
    }
  }
  return { flow, downstream };
};

const stampRiverCell = (
  heights: Float32Array,
  riverMask: Float32Array,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  nIdx: number,
  distM: number,
  maxDist: number,
  centerH: number,
  carveDepth: number,
): void => {
  if (lockedPads[nIdx]) return;
  const t = 1 - clamp01(distM / maxDist);
  if (!lakeMask[nIdx]) {
    const carved = Math.max(heights[nIdx]! - carveDepth * 2.5, centerH - carveDepth * t);
    if (heights[nIdx]! > carved) heights[nIdx] = carved;
  }
  if (t > riverMask[nIdx]!) riverMask[nIdx] = t;
  if (t >= 0.22 && !lakeMask[nIdx]) {
    const qBed = Math.round(heights[nIdx]!);
    const wLvl = Math.max(Math.floor(heights[nIdx]!) + 0.85, qBed + 0.75);
    if (wLvl > waterLevel[nIdx]!) waterLevel[nIdx] = wLvl;
  }
};

const stampRiverChannel = (
  heights: Float32Array,
  riverMask: Float32Array,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  gridSize: number,
  cellSize: number,
  cx: number,
  cz: number,
  widthM: number,
  carveDepth: number,
): void => {
  const maxDist = Math.max(cellSize * 1.45, widthM * 0.7);
  const radCells = Math.max(1, Math.ceil(maxDist / cellSize));
  const centerH = heights[cz * gridSize + cx]!;
  const minZ = Math.max(1, cz - radCells);
  const maxZ = Math.min(gridSize - 2, cz + radCells);
  const minX = Math.max(1, cx - radCells);
  const maxX = Math.min(gridSize - 2, cx + radCells);
  for (let nz = minZ; nz <= maxZ; nz += 1) {
    const dz = nz - cz;
    const rowBase = nz * gridSize;
    for (let nx = minX; nx <= maxX; nx += 1) {
      const distM = Math.hypot(nx - cx, dz) * cellSize;
      if (distM <= maxDist) {
        stampRiverCell(
          heights,
          riverMask,
          waterLevel,
          lakeMask,
          lockedPads,
          rowBase + nx,
          distM,
          maxDist,
          centerH,
          carveDepth,
        );
      }
    }
  }
};

interface RiverTraceCtx {
  readonly heights: Float32Array;
  readonly flow: Float32Array;
  readonly downstream: Int32Array;
  readonly claimed: Uint8Array;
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

const previewStepReason = (
  cur: number,
  steps: number,
  ctx: RiverTraceCtx,
): 'sea' | 'lake' | 'confluence' | 'edge' | 'flat' | null => {
  if (ctx.lakeMask[cur]) return 'lake';
  if (ctx.edge === 'ocean' && ctx.heights[cur]! <= ctx.seaLevel) return 'sea';
  const next = ctx.downstream[cur]!;
  if (next < 0) return 'flat';
  if (isGridBorder(next, ctx.gridSize)) return 'edge';
  if (ctx.claimed[next] && steps > 6) return 'confluence';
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
  maxFlow: number,
  points: [number, number, number][],
  ctx: RiverTraceCtx,
): number => {
  if (ctx.edge === 'ocean' && ctx.heights[cur]! <= ctx.seaLevel) return -1;
  const next = ctx.downstream[cur]!;
  const isLandlockedTerminus =
    next < 0 ||
    (ctx.edge === 'landlocked' &&
      (ctx.heights[cur]! <= ctx.seaLevel || isGridBorder(next, ctx.gridSize)));
  if (isLandlockedTerminus) {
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
  if (ctx.claimed[next] && points.length > 6) {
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

const traceSingleRiver = (startIdx: number, id: string, ctx: RiverTraceCtx): WorldRiver | null => {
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
    const sqrtFlow = Math.sqrt(ctx.flow[cur]!);
    stampRiverChannel(
      ctx.heights,
      ctx.riverMask,
      ctx.waterLevel,
      ctx.lakeMask,
      ctx.lockedPads,
      ctx.gridSize,
      ctx.cellSize,
      cx,
      cz,
      Math.min(3.4, 1.2 + sqrtFlow * 0.09),
      Math.min(2.4, 0.8 + sqrtFlow * 0.06),
    );
    points.push([wx, ctx.heights[cur]!, wz]);
    maxFlow = Math.max(maxFlow, ctx.flow[cur]!);
    const next = finishRiverStep(cur, maxFlow, points, ctx);
    if (next < 0) break;
    ctx.claimed[cur] = 1;
    cur = next;
  }
  return points.length >= 6
    ? { id, points, maxFlow, width: Math.min(3.4, 1.2 + Math.sqrt(maxFlow) * 0.09) }
    : null;
};

const hasNearbyPickedSource = (
  pickedX: Int32Array,
  pickedZ: Int32Array,
  pickedCount: number,
  sx: number,
  sz: number,
  minSep: number,
): boolean => {
  for (let i = 0; i < pickedCount; i += 1) {
    if (Math.hypot(pickedX[i]! - sx, pickedZ[i]! - sz) < minSep) return true;
  }
  return false;
};

const collectRiverSources = (ctx: RiverTraceCtx): number[] => {
  const count = ctx.gridSize * ctx.gridSize;
  const minFlow = Math.max(18, ctx.gridSize * 0.42);
  const sources: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const ok =
      !ctx.lakeMask[i] &&
      !ctx.lockedPads[i] &&
      ctx.heights[i]! > ctx.seaLevel + 6 &&
      ctx.flow[i]! >= minFlow &&
      ctx.downstream[i]! >= 0;
    if (ok) sources.push(i);
  }
  sources.sort((a, b) => ctx.heights[b]! - ctx.heights[a]! || ctx.flow[b]! - ctx.flow[a]! || a - b);
  return sources;
};

const isUsableRiverPreview = (
  startIdx: number,
  ctx: RiverTraceCtx,
  minEdgeRun: number,
): boolean => {
  const preview = previewRiverPath(startIdx, ctx);
  if (preview.steps < 6) return false;
  return !(ctx.edge === 'landlocked' && preview.endReason === 'edge' && preview.steps < minEdgeRun);
};

const traceRivers = (ctx: RiverTraceCtx, riverTarget: number): WorldRiver[] => {
  if (riverTarget <= 0) return [];
  const sources = collectRiverSources(ctx);
  const maxRivers = Math.max(1, Math.round(riverTarget));
  const rivers: WorldRiver[] = [];
  const minSep = Math.max(6, Math.floor(ctx.gridSize / 10));
  const minEdgeRun = Math.max(24, Math.floor(ctx.gridSize * 0.22));
  const pickedX = new Int32Array(maxRivers);
  const pickedZ = new Int32Array(maxRivers);
  let pickedCount = 0;
  for (let i = 0; i < sources.length && rivers.length < maxRivers; i += 1) {
    const startIdx = sources[i]!;
    const sx = startIdx % ctx.gridSize;
    const sz = (startIdx - sx) / ctx.gridSize;
    if (
      ctx.claimed[startIdx] ||
      hasNearbyPickedSource(pickedX, pickedZ, pickedCount, sx, sz, minSep)
    )
      continue;
    if (!isUsableRiverPreview(startIdx, ctx, minEdgeRun)) continue;
    const river = traceSingleRiver(startIdx, `river_${rivers.length + 1}`, ctx);
    if (river) {
      pickedX[pickedCount] = sx;
      pickedZ[pickedCount] = sz;
      pickedCount += 1;
      rivers.push(river);
    }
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
      heights,
      flow,
      downstream,
      claimed: new Uint8Array(count),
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
