import type { WorldHydrologySpec } from '../../project/world/contract';
import type { WorldLake, WorldRiver } from './contract';
import { clamp01, gridWorldCoord } from './noise';

export interface HydrologyResult {
  readonly lakes: readonly WorldLake[];
  readonly rivers: readonly WorldRiver[];
  readonly riverMask: Float32Array;
  readonly waterLevel: Float32Array;
  readonly flowAccum: Float32Array;
}

class MinHeap {
  private readonly idx: number[] = [];
  private readonly key: number[] = [];

  get size(): number {
    return this.idx.length;
  }

  push(index: number, priority: number): void {
    this.idx.push(index);
    this.key.push(priority);
    this.siftUp(this.idx.length - 1);
  }

  pop(): { readonly index: number; readonly priority: number } {
    const index = this.idx[0]!;
    const priority = this.key[0]!;
    const lastIdx = this.idx.pop()!;
    const lastKey = this.key.pop()!;
    if (this.idx.length > 0) {
      this.idx[0] = lastIdx;
      this.key[0] = lastKey;
      this.siftDown(0);
    }
    return { index, priority };
  }

  private siftUp(pos: number): void {
    let i = pos;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.key[p]! <= this.key[i]!) break;
      this.swap(i, p);
      i = p;
    }
  }

  private siftDown(pos: number): void {
    let i = pos;
    const n = this.idx.length;
    while (true) {
      const l = i * 2 + 1;
      const r = l + 1;
      let best = i;
      if (l < n && this.key[l]! < this.key[best]!) best = l;
      if (r < n && this.key[r]! < this.key[best]!) best = r;
      if (best === i) break;
      this.swap(i, best);
      i = best;
    }
  }

  private swap(a: number, b: number): void {
    [this.idx[a], this.idx[b]] = [this.idx[b]!, this.idx[a]!];
    [this.key[a], this.key[b]] = [this.key[b]!, this.key[a]!];
  }
}

const D8_OFFSETS = [
  [-1, -1, Math.SQRT2],
  [0, -1, 1],
  [1, -1, Math.SQRT2],
  [-1, 0, 1],
  [1, 0, 1],
  [-1, 1, Math.SQRT2],
  [0, 1, 1],
  [1, 1, Math.SQRT2],
] as const;

const seedBoundaryHeap = (
  heights: Float32Array,
  gridSize: number,
  visited: Uint8Array,
  heap: MinHeap,
): void => {
  for (let z = 0; z < gridSize; z += 1) {
    for (let x = 0; x < gridSize; x += 1) {
      if (x > 0 && z > 0 && x < gridSize - 1 && z < gridSize - 1) continue;
      const idx = z * gridSize + x;
      visited[idx] = 1;
      heap.push(idx, heights[idx]!);
    }
  }
};

const priorityFloodFill = (heights: Float32Array, gridSize: number): Float32Array => {
  const filled = new Float32Array(heights);
  const visited = new Uint8Array(gridSize * gridSize);
  const heap = new MinHeap();
  seedBoundaryHeap(heights, gridSize, visited, heap);
  while (heap.size > 0) {
    const { index, priority } = heap.pop();
    const cx = index % gridSize;
    const cz = (index - cx) / gridSize;
    for (const [dx, dz] of D8_OFFSETS) {
      const nx = cx + dx;
      const nz = cz + dz;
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
  order.sort((a, b) => filled[b]! - filled[a]! || a - b);
  for (let k = 0; k < count; k += 1) {
    const idx = order[k]!;
    const cx = idx % gridSize;
    const cz = (idx - cx) / gridSize;
    if (cx === 0 || cz === 0 || cx === gridSize - 1 || cz === gridSize - 1) continue;
    const h = filled[idx]!;
    let bestSlope = 0;
    let bestIdx = -1;
    for (const [dx, dz, dist] of D8_OFFSETS) {
      const nIdx = (cz + dz) * gridSize + (cx + dx);
      const slope = (h - filled[nIdx]!) / dist;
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
  readonly cells: number[];
  readonly level: number;
  readonly sumX: number;
  readonly sumZ: number;
}

const floodLakeComponent = (
  startIdx: number,
  heights: Float32Array,
  filled: Float32Array,
  visited: Uint8Array,
  gridSize: number,
  size: number,
  seaLevel: number,
): LakeCandidate => {
  const queue = [startIdx];
  visited[startIdx] = 1;
  const cells: number[] = [];
  let levelSum = 0;
  let sumX = 0;
  let sumZ = 0;
  while (queue.length > 0) {
    const cur = queue.pop()!;
    cells.push(cur);
    levelSum += filled[cur]!;
    const cx = cur % gridSize;
    const cz = (cur - cx) / gridSize;
    sumX += gridWorldCoord(cx, gridSize, size);
    sumZ += gridWorldCoord(cz, gridSize, size);
    for (const [dx, dz] of D8_OFFSETS) {
      const nx = cx + dx;
      const nz = cz + dz;
      if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
      const nIdx = nz * gridSize + nx;
      if (visited[nIdx] || filled[nIdx]! - heights[nIdx]! < 0.4 || heights[nIdx]! <= seaLevel)
        continue;
      visited[nIdx] = 1;
      queue.push(nIdx);
    }
  }
  return { cells, level: levelSum / cells.length, sumX, sumZ };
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
  const candidates: LakeCandidate[] = [];
  for (let i = 0; i < count; i += 1) {
    if (visited[i] || filled[i]! - heights[i]! < 0.75 || heights[i]! <= seaLevel) continue;
    const comp = floodLakeComponent(i, heights, filled, visited, gridSize, size, seaLevel);
    if (comp.cells.length >= 5) candidates.push(comp);
  }
  candidates.sort((a, b) => b.cells.length - a.cells.length);
  const limit =
    maxLakes === 1 ? candidates.length : Math.min(candidates.length, Math.round(maxLakes));
  const lakes: WorldLake[] = [];
  for (let li = 0; li < limit; li += 1) {
    const c = candidates[li]!;
    for (const idx of c.cells) waterLevel[idx] = Math.max(waterLevel[idx]!, c.level);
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
  for (let dz = -radCells; dz <= radCells; dz += 1) {
    for (let dx = -radCells; dx <= radCells; dx += 1) {
      const nx = cx + dx;
      const nz = cz + dz;
      if (nx < 1 || nz < 1 || nx >= gridSize - 1 || nz >= gridSize - 1) continue;
      const distM = Math.hypot(dx, dz) * cellSize;
      if (distM > widthM * 0.65) continue;
      const t = 1 - clamp01(distM / (widthM * 0.65));
      const nIdx = nz * gridSize + nx;
      const carved = Math.max(heights[nIdx]! - carveDepth * 2.5, centerH - carveDepth * t);
      if (heights[nIdx]! > carved) heights[nIdx] = carved;
      riverMask[nIdx] = Math.max(riverMask[nIdx]!, t);
      waterLevel[nIdx] = Math.max(waterLevel[nIdx]!, heights[nIdx]! + 0.55);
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
    const widthM = Math.min(3.4, 1.2 + Math.sqrt(flow[cur]!) * 0.09);
    const depthM = Math.min(2.4, 0.8 + Math.sqrt(flow[cur]!) * 0.06);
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
  const claimed = new Uint8Array(count);
  const rivers: WorldRiver[] = [];
  const minSep = Math.max(6, Math.floor(gridSize / 10));
  const picked: [number, number][] = [];
  for (const startIdx of sources) {
    if (rivers.length >= Math.max(1, Math.round(riverTarget))) break;
    const sx = startIdx % gridSize;
    const sz = (startIdx - sx) / gridSize;
    if (claimed[startIdx] || picked.some(([px, pz]) => Math.hypot(px - sx, pz - sz) < minSep))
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
      picked.push([sx, sz]);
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
