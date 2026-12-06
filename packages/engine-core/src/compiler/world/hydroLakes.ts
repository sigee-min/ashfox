import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldLake } from './contract';
import { gridWorldCoord } from './noise';

const D8_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const D8_DZ = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);

interface LakeCandidate {
  readonly cells: Int32Array;
  readonly level: number;
  readonly maxDepth: number;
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
  lockedPads?: Uint8Array,
): LakeCandidate => {
  let qLen = 1;
  queue[0] = startIdx;
  visited[startIdx] = 1;
  let cellCount = 0;
  let levelSum = 0;
  let maxDepth = 0;
  let sumX = 0;
  let sumZ = 0;
  while (qLen > 0) {
    qLen -= 1;
    const cur = queue[qLen]!;
    cellsScratch[cellCount] = cur;
    cellCount += 1;
    levelSum += filled[cur]!;
    const depth = filled[cur]! - heights[cur]!;
    if (depth > maxDepth) maxDepth = depth;
    const cx = cur % gridSize;
    const cz = (cur - cx) / gridSize;
    sumX += gridWorldCoord(cx, gridSize, size);
    sumZ += gridWorldCoord(cz, gridSize, size);
    for (let d = 0; d < 8; d += 1) {
      const nx = cx + D8_DX[d]!;
      const nz = cz + D8_DZ[d]!;
      if (nx < 0 || nz < 0 || nx >= gridSize || nz >= gridSize) continue;
      const nIdx = nz * gridSize + nx;
      if (
        visited[nIdx] ||
        lockedPads?.[nIdx] ||
        filled[nIdx]! - heights[nIdx]! < 0.4 ||
        heights[nIdx]! <= seaLevel
      )
        continue;
      visited[nIdx] = 1;
      queue[qLen] = nIdx;
      qLen += 1;
    }
  }
  return {
    cells: cellsScratch.slice(0, cellCount),
    level: levelSum / cellCount,
    maxDepth,
    sumX,
    sumZ,
  };
};

const commitLakeCandidate = (
  c: LakeCandidate,
  id: string,
  heights: Float32Array,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  cellSize: number,
): WorldLake => {
  const safeLevel = Math.floor(c.level) + 0.85;
  for (let k = 0; k < c.cells.length; k += 1) {
    const idx = c.cells[k]!;
    lakeMask[idx] = 1;
    if (Math.round(heights[idx]!) >= safeLevel - 0.1) {
      heights[idx] = Math.min(heights[idx]!, Math.floor(safeLevel) - 1);
    }
    if (safeLevel > waterLevel[idx]!) waterLevel[idx] = safeLevel;
  }
  return {
    id,
    center: [c.sumX / c.cells.length, c.sumZ / c.cells.length],
    radius: Math.sqrt((c.cells.length * cellSize * cellSize) / Math.PI),
    waterLevel: safeLevel,
    cellCount: c.cells.length,
  };
};

/** Extracts depression-filled basin lakes and marks quantization-safe lake water levels. */
export const extractLakes = (
  heights: Float32Array,
  filled: Float32Array,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  gridSize: number,
  size: number,
  cellSize: number,
  seaLevel: number,
  maxLakes: number,
  lockedPads?: Uint8Array,
): WorldLake[] => {
  if (maxLakes <= 0) return [];
  const count = gridSize * gridSize;
  const visited = new Uint8Array(count);
  const queue = new Int32Array(count);
  const cellsScratch = new Int32Array(count);
  const candidates: LakeCandidate[] = [];
  for (let i = 0; i < count; i += 1) {
    if (
      visited[i] ||
      lockedPads?.[i] ||
      filled[i]! - heights[i]! < 0.75 ||
      heights[i]! <= seaLevel
    ) {
      continue;
    }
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
      lockedPads,
    );
    if (comp.cells.length >= 5 && comp.maxDepth >= 2.0) candidates.push(comp);
  }
  candidates.sort((a, b) => b.cells.length - a.cells.length);
  const limit =
    maxLakes === 1 ? candidates.length : Math.min(candidates.length, Math.round(maxLakes));
  const lakes: WorldLake[] = [];
  for (let li = 0; li < limit; li += 1) {
    lakes.push(
      commitLakeCandidate(
        candidates[li]!,
        `lake_${li + 1}`,
        heights,
        waterLevel,
        lakeMask,
        cellSize,
      ),
    );
  }
  return lakes;
};

const stampPondCell = (
  nIdx: number,
  distM: number,
  radiusM: number,
  pondLevel: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
): boolean => {
  if (distM > radiusM || lockedPads[nIdx]) return false;
  const t = 1 - clamp01(distM / radiusM);
  const bedTarget = pondLevel - (0.95 + t * 1.4);
  if (heights[nIdx]! > bedTarget) heights[nIdx] = bedTarget;
  lakeMask[nIdx] = 1;
  if (pondLevel > waterLevel[nIdx]!) waterLevel[nIdx] = pondLevel;
  return true;
};

const pushLakeNeighbor = (
  ni: number,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  visited: Uint8Array,
  stack: Int32Array,
  top: number,
): number => {
  if (ni < 0 || visited[ni] || !lakeMask[ni] || lockedPads[ni]) return top;
  visited[ni] = 1;
  stack[top] = ni;
  return top + 1;
};

const collectLakeComponent = (
  start: number,
  gridSize: number,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  visited: Uint8Array,
  stack: Int32Array,
): number[] => {
  const cells: number[] = [];
  let top = 1;
  stack[0] = start;
  visited[start] = 1;
  while (top > 0) {
    top -= 1;
    const cur = stack[top]!;
    cells.push(cur);
    const x = cur % gridSize;
    const z = (cur - x) / gridSize;
    if (x > 0) top = pushLakeNeighbor(cur - 1, lakeMask, lockedPads, visited, stack, top);
    if (x + 1 < gridSize)
      top = pushLakeNeighbor(cur + 1, lakeMask, lockedPads, visited, stack, top);
    if (z > 0) top = pushLakeNeighbor(cur - gridSize, lakeMask, lockedPads, visited, stack, top);
    if (z + 1 < gridSize)
      top = pushLakeNeighbor(cur + gridSize, lakeMask, lockedPads, visited, stack, top);
  }
  return cells;
};

/** Propagates minimum dry-bank containment caps across every cell of each connected lake. */
export const propagateLakeComponentCaps = (
  caps: Float32Array,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  gridSize: number,
): void => {
  const count = caps.length;
  const visited = new Uint8Array(count);
  const stack = new Int32Array(count);
  for (let i = 0; i < count; i += 1) {
    if (!lakeMask[i] || lockedPads[i] || visited[i]) continue;
    const cells = collectLakeComponent(i, gridSize, lakeMask, lockedPads, visited, stack);
    let minCap = Infinity;
    for (const c of cells) minCap = Math.min(minCap, caps[c]!);
    if (minCap < Infinity) {
      for (const c of cells) caps[c] = minCap;
    }
  }
};

const sampleLakeComponentLevel = (
  lake: WorldLake,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
): number => {
  const cellSize = size / (gridSize - 1);
  const half = size * 0.5;
  const cx = Math.max(0, Math.min(gridSize - 1, Math.round((lake.center[0] + half) / cellSize)));
  const cz = Math.max(0, Math.min(gridSize - 1, Math.round((lake.center[1] + half) / cellSize)));
  const centerIdx = cz * gridSize + cx;
  if (lakeMask[centerIdx] && !lockedPads[centerIdx]) return waterLevel[centerIdx]!;
  const rad = Math.max(2, Math.ceil(lake.radius / cellSize) + 1);
  let [bestDist, bestLevel] = [Infinity, lake.waterLevel];
  for (let dz = -rad; dz <= rad; dz += 1) {
    const nz = cz + dz;
    if (nz < 0 || nz >= gridSize) continue;
    for (let dx = -rad; dx <= rad; dx += 1) {
      const nx = cx + dx;
      const ni = nz * gridSize + nx;
      if (nx < 0 || nx >= gridSize || !lakeMask[ni] || lockedPads[ni]) continue;
      const d = dx * dx + dz * dz;
      if (d < bestDist) [bestDist, bestLevel] = [d, waterLevel[ni]!];
    }
  }
  return bestLevel;
};

/** Synchronizes exported lake descriptors with post-containment lake water levels. */
export const syncLakeDescriptors = (
  lakes: WorldLake[],
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  gridSize: number,
  size: number,
): void => {
  for (let i = 0; i < lakes.length; i += 1) {
    const lake = lakes[i]!;
    const level = sampleLakeComponentLevel(lake, waterLevel, lakeMask, lockedPads, gridSize, size);
    if (level !== lake.waterLevel) lakes[i] = { ...lake, waterLevel: level };
  }
};

/** Carves and floods a natural terminus tarn/pond for inland-terminating rivers in landlocked basins. */
export const carveTerminusPond = (
  termIdx: number,
  flow: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  lakes: WorldLake[],
  gridSize: number,
  size: number,
  cellSize: number,
): void => {
  const rawX = termIdx % gridSize;
  const rawZ = (termIdx - rawX) / gridSize;
  const margin = Math.max(3, Math.ceil(5 / cellSize));
  const cx = Math.max(margin, Math.min(gridSize - 1 - margin, rawX));
  const cz = Math.max(margin, Math.min(gridSize - 1 - margin, rawZ));
  const radiusM = Math.min(8.5, Math.max(4.5, 3.2 + Math.sqrt(flow) * 0.25));
  const radCells = Math.max(2, Math.ceil(radiusM / cellSize));
  const pondLevel = Math.floor(heights[cz * gridSize + cx]!) + 0.85;
  let cells = 0;
  for (let dz = -radCells; dz <= radCells; dz += 1) {
    const nz = cz + dz;
    if (nz <= 0 || nz >= gridSize - 1) continue;
    for (let dx = -radCells; dx <= radCells; dx += 1) {
      const nx = cx + dx;
      if (nx <= 0 || nx >= gridSize - 1) continue;
      if (
        stampPondCell(
          nz * gridSize + nx,
          Math.hypot(dx, dz) * cellSize,
          radiusM,
          pondLevel,
          heights,
          waterLevel,
          lakeMask,
          lockedPads,
        )
      ) {
        cells += 1;
      }
    }
  }
  if (cells > 0) {
    lakes.push({
      id: `lake_${lakes.length + 1}`,
      center: [gridWorldCoord(cx, gridSize, size), gridWorldCoord(cz, gridSize, size)],
      radius: radiusM,
      waterLevel: pondLevel,
      cellCount: cells,
    });
  }
};
