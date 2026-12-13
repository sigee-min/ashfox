import { clamp01 } from '@ashfox/internal-contracts';
import type { WorldLake } from './contract';
import { gridWorldCoord } from './noise';

const D8_DX = new Int8Array([-1, 0, 1, -1, 1, -1, 0, 1]);
const D8_DZ = new Int8Array([-1, -1, -1, 0, 0, 1, 1, 1]);

export interface LakeSeed {
  readonly lake: Omit<WorldLake, 'waterLevel'>;
  readonly member: number;
}

export const lakeWorkspace = (count: number) => ({
  cells: new Int32Array(count),
  visited: new Uint8Array(count),
});
export type LakeWorkspace = ReturnType<typeof lakeWorkspace>;

// Keep completed ranges at the front and the DFS stack at the back.
// Each index enters once, so the two ends cannot cross.
export const collectBasin = (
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
    for (let d = 0; d < 8; d++) {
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
  let maxDepth = 0,
    level = 0,
    sumX = 0,
    sumZ = 0;
  for (let k = offset; k < end; k++) {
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
  heights: Float32Array,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  cellSize: number,
): LakeSeed['lake'] => {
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

export interface LakeGrid {
  readonly heights: Float32Array;
  readonly waterLevel: Float32Array;
  readonly lakeMask: Uint8Array;
  readonly gridSize: number;
  readonly cellSize: number;
  readonly lockedPads: Uint8Array;
}

/** Extracts depression-filled basin lakes and marks quantization-safe lake water levels. */
export const extractLakes = (
  region: LakeGrid,
  filled: Float32Array,
  size: number,
  seaLevel: number,
  maxLakes: number,
  work: LakeWorkspace,
): LakeSeed[] => {
  const { heights, waterLevel, lakeMask, gridSize, cellSize, lockedPads } = region;
  const count = gridSize * gridSize;
  const { visited, cells } = work;
  const accepts = (i: number) =>
    !lockedPads[i] && filled[i]! - heights[i]! >= 0.4 && heights[i]! > seaLevel;
  const candidates: LakeCandidate[] = [];
  let offset = 0;
  for (let i = 0; i < count; i++) {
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
  const lakes: LakeSeed[] = [];
  for (let li = 0; li < limit; li++) {
    const c = candidates[li]!;
    lakes.push({
      member: cells[c.offset]!,
      lake: commitLakeCandidate(
        cells,
        c,
        `lake_${li + 1}`,
        heights,
        waterLevel,
        lakeMask,
        cellSize,
      ),
    });
  }
  return lakes;
};

/** Carves and floods a natural terminus tarn/pond for inland-terminating rivers in landlocked basins. */
export const carveTerminusPond = (
  termIdx: number,
  flow: number,
  heights: Float32Array,
  waterLevel: Float32Array,
  lakeMask: Uint8Array,
  lockedPads: Uint8Array,
  lakes: LakeSeed[],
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
  const member = cz * gridSize + cx;
  if (cx >= gridSize - 1 || cz >= gridSize - 1 || lockedPads[member]) return;
  const pondLevel = Math.floor(heights[member]!) + 0.85;

  // Use the same connectivity as containment, with scratch space local to the pond.
  const reach = Math.min(gridSize - 1, Math.ceil(radiusM / cellSize));
  const width = 2 * reach + 1;
  const work = lakeWorkspace(width * width);
  const start = reach * width + reach;
  const left = cx - reach;
  const top = cz - reach;
  const cellCount = collectBasin(work, 0, start, width, (i) => {
    const x = left + (i % width);
    const z = top + Math.floor(i / width);
    if (x <= 0 || z <= 0 || x >= gridSize - 1 || z >= gridSize - 1) return false;
    return !lockedPads[z * gridSize + x] && Math.hypot(x - cx, z - cz) * cellSize <= radiusM;
  });
  for (let k = 0; k < cellCount; k++) {
    const i = work.cells[k]!;
    const x = left + (i % width);
    const z = top + Math.floor(i / width);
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
