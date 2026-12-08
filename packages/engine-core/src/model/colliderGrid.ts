import type { Vec3 } from './identity';

export interface BoxBounds {
  readonly min: Vec3;
  readonly max: Vec3;
}

interface CellRange {
  readonly x0: number;
  readonly x1: number;
  readonly y0: number;
  readonly y1: number;
  readonly z0: number;
  readonly z1: number;
}

export interface SpatialGrid {
  readonly invCell: number;
  readonly cells: Map<number, number[]>;
  readonly large: number[];
  readonly all: number[];
  readonly inLarge: Uint8Array;
}

interface ScanState {
  readonly boxes: readonly BoxBounds[];
  readonly alive: Uint8Array;
  readonly seenMark: Int32Array;
  readonly stamp: number;
  readonly onNeighbor: (k: number) => void;
}

const MAX_INSERT_CELLS = 64;
const MAX_QUERY_CELLS = 125;
const COMPACT_DEAD_SKIPS = 64;
const CELL_MASK = 0x1ffff;
const CELL_STRIDE_Y = 131_072;
const CELL_STRIDE_X = 17_179_869_184;

const cellKey = (cx: number, cy: number, cz: number): number =>
  (cx & CELL_MASK) * CELL_STRIDE_X + (cy & CELL_MASK) * CELL_STRIDE_Y + (cz & CELL_MASK);

const boxCellRange = (box: BoxBounds, invCell: number, pad: number): CellRange => ({
  x0: Math.floor((box.min[0] - pad) * invCell),
  x1: Math.floor((box.max[0] + pad) * invCell),
  y0: Math.floor((box.min[1] - pad) * invCell),
  y1: Math.floor((box.max[1] + pad) * invCell),
  z0: Math.floor((box.min[2] - pad) * invCell),
  z1: Math.floor((box.max[2] + pad) * invCell),
});

const rangeCellCount = (r: CellRange): number =>
  (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1) * (r.z1 - r.z0 + 1);

const addToCell = (cells: Map<number, number[]>, key: number, id: number): void => {
  const bucket = cells.get(key);
  if (bucket) bucket.push(id);
  else cells.set(key, [id]);
};

const insertRange = (grid: SpatialGrid, id: number, r: CellRange): void => {
  for (let cx = r.x0; cx <= r.x1; cx += 1) {
    for (let cy = r.y0; cy <= r.y1; cy += 1) {
      for (let cz = r.z0; cz <= r.z1; cz += 1) {
        addToCell(grid.cells, cellKey(cx, cy, cz), id);
      }
    }
  }
};

const inRange = (cx: number, cy: number, cz: number, r: CellRange): boolean =>
  cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1 && cz >= r.z0 && cz <= r.z1;

const insertRangeDiff = (grid: SpatialGrid, id: number, oldR: CellRange, newR: CellRange): void => {
  for (let cx = newR.x0; cx <= newR.x1; cx += 1) {
    for (let cy = newR.y0; cy <= newR.y1; cy += 1) {
      for (let cz = newR.z0; cz <= newR.z1; cz += 1) {
        if (!inRange(cx, cy, cz, oldR)) addToCell(grid.cells, cellKey(cx, cy, cz), id);
      }
    }
  }
};

const computeCellSize = (
  boxes: readonly BoxBounds[],
  ids: readonly number[],
  pad: number,
): number => {
  const exts = new Float64Array(ids.length);
  for (let i = 0; i < ids.length; i += 1) {
    const b = boxes[ids[i]!]!;
    exts[i] = Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
  }
  exts.sort();
  const median = exts[ids.length >> 1] ?? 1;
  return Math.max(median * 1.5, pad * 4, 1e-3);
};

const compareClusterOrder = (boxes: readonly BoxBounds[], ia: number, ib: number): number => {
  const a = boxes[ia]!;
  const b = boxes[ib]!;
  return a.min[0] - b.min[0] || a.min[1] - b.min[1] || a.min[2] - b.min[2] || ia - ib;
};

export const buildGroupGrid = (
  boxes: readonly BoxBounds[],
  ids: number[],
  pad: number,
  totalCount: number,
): SpatialGrid => {
  ids.sort((ia, ib) => compareClusterOrder(boxes, ia, ib));
  const invCell = 1 / computeCellSize(boxes, ids, pad);
  const grid: SpatialGrid = {
    invCell,
    cells: new Map(),
    large: [],
    all: [...ids],
    inLarge: new Uint8Array(totalCount),
  };
  for (const id of ids) {
    const r = boxCellRange(boxes[id]!, invCell, 0);
    if (rangeCellCount(r) <= MAX_INSERT_CELLS) {
      insertRange(grid, id, r);
    } else {
      grid.large.push(id);
      grid.inLarge[id] = 1;
    }
  }
  return grid;
};

export const reindexCluster = (
  grid: SpatialGrid,
  id: number,
  oldBox: BoxBounds,
  newBox: BoxBounds,
): void => {
  if (grid.inLarge[id]) return;
  const oldR = boxCellRange(oldBox, grid.invCell, 0);
  const newR = boxCellRange(newBox, grid.invCell, 0);
  if (
    oldR.x0 === newR.x0 &&
    oldR.x1 === newR.x1 &&
    oldR.y0 === newR.y0 &&
    oldR.y1 === newR.y1 &&
    oldR.z0 === newR.z0 &&
    oldR.z1 === newR.z1
  ) {
    return;
  }
  if (rangeCellCount(newR) <= MAX_INSERT_CELLS) {
    insertRangeDiff(grid, id, oldR, newR);
  } else {
    grid.large.push(id);
    grid.inLarge[id] = 1;
  }
};

const compactListOrder = (list: number[], alive: Uint8Array): void => {
  let dst = 0;
  for (let i = 0; i < list.length; i += 1) {
    const id = list[i]!;
    if (!alive[id]) continue;
    if (dst !== i) list[dst] = id;
    dst += 1;
  }
  list.length = dst;
};

const lowerBoundX = (boxes: readonly BoxBounds[], list: readonly number[], x: number): number => {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (boxes[list[mid]!]!.min[0] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const scanBucketAll = (scan: ScanState, list: number[], rem: number): number => {
  const { alive, seenMark, stamp, onNeighbor } = scan;
  let left = rem;
  let i = 0;
  while (i < list.length && left > 0) {
    const k = list[i]!;
    if (!alive[k]) {
      list[i] = list[list.length - 1]!;
      list.pop();
      continue;
    }
    i += 1;
    if (seenMark[k] === stamp) continue;
    seenMark[k] = stamp;
    left -= 1;
    onNeighbor(k);
  }
  return left;
};

const scanBucketDir = (
  scan: ScanState,
  list: number[],
  start: number,
  step: number,
  limit: number,
): { used: number; dead: number } => {
  const { alive, seenMark, stamp, onNeighbor } = scan;
  let used = 0;
  let dead = 0;
  for (let i = start; i >= 0 && i < list.length && used < limit; i += step) {
    const k = list[i]!;
    if (!alive[k]) {
      dead += 1;
      continue;
    }
    if (seenMark[k] === stamp) continue;
    seenMark[k] = stamp;
    used += 1;
    onNeighbor(k);
  }
  return { used, dead };
};

const scanBucketBounded = (scan: ScanState, list: number[], a: number, rem: number): number => {
  if (list.length <= rem) return scanBucketAll(scan, list, rem);
  const pos = lowerBoundX(scan.boxes, list, scan.boxes[a]!.min[0]);
  const fwdLimit = pos === 0 ? rem : Math.max(1, (rem + 1) >> 1);
  const fwd = scanBucketDir(scan, list, pos, 1, fwdLimit);
  let left = rem - fwd.used;
  let dead = fwd.dead;
  if (left > 0 && pos > 0) {
    const bwd = scanBucketDir(scan, list, pos - 1, -1, left);
    left -= bwd.used;
    dead += bwd.dead;
  }
  if (dead >= COMPACT_DEAD_SKIPS) compactListOrder(list, scan.alive);
  return left;
};

const scanGridCells = (
  scan: ScanState,
  grid: SpatialGrid,
  r: CellRange,
  a: number,
  rem: number,
): number => {
  let left = rem;
  for (let cx = r.x0; cx <= r.x1 && left > 0; cx += 1) {
    for (let cy = r.y0; cy <= r.y1 && left > 0; cy += 1) {
      for (let cz = r.z0; cz <= r.z1 && left > 0; cz += 1) {
        const bucket = grid.cells.get(cellKey(cx, cy, cz));
        if (bucket) left = scanBucketBounded(scan, bucket, a, left);
      }
    }
  }
  return left;
};

export const forEachClusterNeighbor = (
  grid: SpatialGrid,
  boxes: readonly BoxBounds[],
  alive: Uint8Array,
  seenMark: Int32Array,
  stamp: number,
  a: number,
  pad: number,
  limit: number,
  onNeighbor: (k: number) => void,
): void => {
  seenMark[a] = stamp;
  const scan: ScanState = { boxes, alive, seenMark, stamp, onNeighbor };
  const r = boxCellRange(boxes[a]!, grid.invCell, pad);
  let left = limit;
  if (rangeCellCount(r) <= MAX_QUERY_CELLS) {
    left = scanGridCells(scan, grid, r, a, left);
  } else {
    left = scanBucketBounded(scan, grid.all, a, left);
  }
  if (left > 0 && grid.large.length > 0) {
    scanBucketBounded(scan, grid.large, a, left);
  }
};
