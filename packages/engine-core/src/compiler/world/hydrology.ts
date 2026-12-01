import type { WorldHydrologySpec } from '../../project/world/contract';
import type { WorldLake, WorldRiver } from './contract';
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

interface LakeCandidate {
  readonly cells: Int32Array;
  readonly level: number;
  readonly sumX: number;
  readonly sumZ: number;
}

const floodLakeComponent = (
  startIdx: number,
  heights: Float32Array,
  filled: Float32Array,
  visited: Uint8Array,
  queue: Int32Array,
  cellsScratch: Int32Array,
  gridSize: number,
  size: number,
  seaLevel: number,
): LakeCandidate => {
  let qLen = 1;
  queue[0] = startIdx;
  visited[startIdx] = 1;
  let cellCount = 0;
  let levelSum = 0;
  let sumX = 0;
  let sumZ = 0;
  while (qLen > 0) {
    qLen -= 1;
    const cur = queue[qLen]!;
    cellsScratch[cellCount] = cur;
    cellCount += 1;
    levelSum += filled[cur]!;
    const cx = cur % gridSize;
    const cz = (cur - cx) / gridSize;
    sumX += gridWorldCoord(cx, gridSize, size);
    sumZ += gridWorldCoord(cz, gridSize, size);
    for (let d = 0; d < 8; d += 1) {
      const nx = cx + D8_DX[d]!;
      const nz = cz + D8_DZ[d]!;
      if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
      const nIdx = nz * gridSize + nx;
      if (visited[nIdx] || filled[nIdx]! - heights[nIdx]! < 0.4 || heights[nIdx]! <= seaLevel)
        continue;
      visited[nIdx] = 1;
      queue[qLen] = nIdx;
      qLen += 1;
    }
  }
  return {
    cells: cellsScratch.slice(0, cellCount),
    level: levelSum / cellCount,
    sumX,
    sumZ,
  };
};

const extractLakes = (
  heights: Float32Array,
  filled: Float32Array,
  waterLevel: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
  maxLakes: number,
): WorldLake[] => {
  if (maxLakes <= 0) return [];
  const count = gridSize * gridSize;
  const visited = new Uint8Array(count);
  const queue = new Int32Array(count);
  const cellsScratch = new Int32Array(count);
  const candidates: LakeCandidate[] = [];
  for (let i = 0; i < count; i += 1) {
    if (visited[i] || filled[i]! - heights[i]! < 0.75 || heights[i]! <= seaLevel) continue;
    const comp = floodLakeComponent(
      i,
      heights,
      filled,
      visited,
      queue,
      cellsScratch,
      gridSize,
      size,
      seaLevel,
    );
    if (comp.cells.length >= 5) candidates.push(comp);
  }
  candidates.sort((a, b) => b.cells.length - a.cells.length);
  const limit =
    maxLakes === 1 ? candidates.length : Math.min(candidates.length, Math.round(maxLakes));
  const lakes: WorldLake[] = [];
  for (let li = 0; li < limit; li += 1) {
    const c = candidates[li]!;
    for (let k = 0; k < c.cells.length; k += 1) {
      const idx = c.cells[k]!;
      if (c.level > waterLevel[idx]!) waterLevel[idx] = c.level;
    }
    lakes.push({
      id: `lake_${li + 1}`,
      center: [c.sumX / c.cells.length, c.sumZ / c.cells.length],
      radius: Math.sqrt((c.cells.length * cellSize * cellSize) / Math.PI),
      waterLevel: c.level,
      cellCount: c.cells.length,
    });
  }
  return lakes;
};

const stampRiverCell = (
  heights: Float32Array,
  riverMask: Float32Array,
  waterLevel: Float32Array,
  nIdx: number,
  distM: number,
  maxDist: number,
  centerH: number,
  carveDepth: number,
): void => {
  const t = 1 - clamp01(distM / maxDist);
  const carved = Math.max(heights[nIdx]! - carveDepth * 2.5, centerH - carveDepth * t);
  if (heights[nIdx]! > carved) heights[nIdx] = carved;
  if (t > riverMask[nIdx]!) riverMask[nIdx] = t;
  const wLvl = heights[nIdx]! + 0.55;
  if (wLvl > waterLevel[nIdx]!) waterLevel[nIdx] = wLvl;
};

const stampRiverChannel = (
  heights: Float32Array,
  riverMask: Float32Array,
  waterLevel: Float32Array,
  gridSize: number,
  cellSize: number,
  cx: number,
  cz: number,
  widthM: number,
  carveDepth: number,
): void => {
  const radCells = Math.max(1, Math.ceil((widthM * 0.5) / cellSize));
  const centerH = heights[cz * gridSize + cx]!;
  const maxDist = widthM * 0.65;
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

const traceSingleRiver = (
  startIdx: number,
  id: string,
  heights: Float32Array,
  flow: Float32Array,
  downstream: Int32Array,
  claimed: Uint8Array,
  riverMask: Float32Array,
  waterLevel: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
): WorldRiver | null => {
  const points: [number, number, number][] = [];
  let cur = startIdx;
  let maxFlow = flow[cur]!;
  for (let step = 0; step < gridSize * 2 && cur >= 0; step += 1) {
    const cx = cur % gridSize;
    const cz = (cur - cx) / gridSize;
    const sqrtFlow = Math.sqrt(flow[cur]!);
    const widthM = Math.min(3.4, 1.2 + sqrtFlow * 0.09);
    const depthM = Math.min(2.4, 0.8 + sqrtFlow * 0.06);
    stampRiverChannel(heights, riverMask, waterLevel, gridSize, cellSize, cx, cz, widthM, depthM);
    points.push([
      gridWorldCoord(cx, gridSize, size),
      heights[cur]!,
      gridWorldCoord(cz, gridSize, size),
    ]);
    maxFlow = Math.max(maxFlow, flow[cur]!);
    if (heights[cur]! <= seaLevel) break;
    const next = downstream[cur]!;
    if (next < 0 || (claimed[next] && points.length > 6)) break;
    claimed[cur] = 1;
    cur = next;
  }
  return points.length >= 6
    ? {
        id,
        points,
        maxFlow,
        width: Math.min(3.4, 1.2 + Math.sqrt(maxFlow) * 0.09),
      }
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

const traceRivers = (
  heights: Float32Array,
  flow: Float32Array,
  downstream: Int32Array,
  riverMask: Float32Array,
  waterLevel: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
  riverTarget: number,
): WorldRiver[] => {
  if (riverTarget <= 0) return [];
  const count = gridSize * gridSize;
  const minFlow = Math.max(18, gridSize * 0.42);
  const sources: number[] = [];
  for (let i = 0; i < count; i += 1) {
    if (heights[i]! > seaLevel + 6 && flow[i]! >= minFlow && downstream[i]! >= 0) sources.push(i);
  }
  sources.sort((a, b) => heights[b]! - heights[a]! || flow[b]! - flow[a]! || a - b);
  const maxRivers = Math.max(1, Math.round(riverTarget));
  const claimed = new Uint8Array(count);
  const rivers: WorldRiver[] = [];
  const minSep = Math.max(6, Math.floor(gridSize / 10));
  const pickedX = new Int32Array(maxRivers);
  const pickedZ = new Int32Array(maxRivers);
  let pickedCount = 0;
  for (let i = 0; i < sources.length && rivers.length < maxRivers; i += 1) {
    const startIdx = sources[i]!;
    const sx = startIdx % gridSize;
    const sz = (startIdx - sx) / gridSize;
    if (claimed[startIdx] || hasNearbyPickedSource(pickedX, pickedZ, pickedCount, sx, sz, minSep))
      continue;
    const river = traceSingleRiver(
      startIdx,
      `river_${rivers.length + 1}`,
      heights,
      flow,
      downstream,
      claimed,
      riverMask,
      waterLevel,
      gridSize,
      size,
      cellSize,
      seaLevel,
    );
    if (river) {
      pickedX[pickedCount] = sx;
      pickedZ[pickedCount] = sz;
      pickedCount += 1;
      rivers.push(river);
    }
  }
  return rivers;
};

/** Computes depression-filled lakes, D8 flow accumulation, and stepped river channels. */
export const compileHydrology = (
  heights: Float32Array,
  moisture: Float32Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
  spec: WorldHydrologySpec,
): HydrologyResult => {
  const count = gridSize * gridSize;
  const riverMask = new Float32Array(count);
  const waterLevel = new Float32Array(count).fill(-1e6);
  for (let i = 0; i < count; i += 1) {
    if (heights[i]! <= seaLevel) waterLevel[i] = seaLevel + 0.35;
  }
  const filled = priorityFloodFill(heights, gridSize);
  const { flow, downstream } = computeFlowAccum(filled, moisture, gridSize);
  const lakes = extractLakes(
    heights,
    filled,
    waterLevel,
    gridSize,
    size,
    cellSize,
    seaLevel,
    spec.lakes,
  );
  const rivers = traceRivers(
    heights,
    flow,
    downstream,
    riverMask,
    waterLevel,
    gridSize,
    size,
    cellSize,
    seaLevel,
    spec.rivers,
  );
  return { lakes, rivers, riverMask, waterLevel, flowAccum: flow };
};
