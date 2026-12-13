import { MinHeap, sortOrderByHeightDesc } from './hydroSort';

const D8_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const D8_DZ = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);
const D8_DIST = new Float64Array([Math.SQRT2, 1, Math.SQRT2, 1, 1, Math.SQRT2, 1, Math.SQRT2]);

export const visitPerimeter = (width: number, visit: (index: number) => void): void => {
  for (let z = 0; z < width; z++) {
    const row = z * width;
    if (z === 0 || z === width - 1) {
      for (let x = 0; x < width; x++) visit(row + x);
    } else {
      visit(row);
      visit(row + width - 1);
    }
  }
};

/** Fills closed depressions via Priority-Flood so D8 drainage flows continuously without sinks. */
export const priorityFloodFill = (heights: Float32Array, gridSize: number): Float32Array => {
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

// Distinguish a blocked descent from a natural sink that can host a pond.
export const BLOCKED_RECEIVER = -2;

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

/** Computes D8 steepest-descent flow accumulation and downstream receiver indices. */
export const computeFlowAccum = (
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

const seedOceanBoundary = (
  heights: Float32Array,
  gridSize: number,
  seaLevel: number,
  mask: Uint8Array,
  queue: Int32Array,
): number => {
  let qLen = 0;
  visitPerimeter(gridSize, (i) => {
    if (heights[i]! <= seaLevel) {
      mask[i] = 1;
      queue[qLen++] = i;
    }
  });
  return qLen;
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

/** Marks ocean cells connected to grid boundaries below sea level before river carving mutates heights. */
export const buildOceanMask = (
  heights: Float32Array,
  gridSize: number,
  seaLevel: number,
): Uint8Array => {
  const count = gridSize * gridSize;
  const mask = new Uint8Array(count);
  const queue = new Int32Array(count);
  let qLen = seedOceanBoundary(heights, gridSize, seaLevel, mask, queue);
  for (let head = 0; head < qLen; head += 1) {
    qLen = enqueueOceanNeighbors(queue[head]!, heights, gridSize, seaLevel, mask, queue, qLen);
  }
  return mask;
};
