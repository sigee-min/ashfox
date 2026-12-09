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
  allDirty: boolean;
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

const isSafeAxisRange = (lo: number, hi: number): boolean =>
  Number.isSafeInteger(lo) &&
  Number.isSafeInteger(hi) &&
  lo <= hi &&
  Number.isSafeInteger(hi + 1) &&
  Number.isSafeInteger(hi - lo + 1);

const isSafeRange = (r: CellRange): boolean =>
  isSafeAxisRange(r.x0, r.x1) && isSafeAxisRange(r.y0, r.y1) && isSafeAxisRange(r.z0, r.z1);

const safeRangeCellCount = (r: CellRange): number => {
  if (!isSafeRange(r)) return Number.POSITIVE_INFINITY;
  const total = (r.x1 - r.x0 + 1) * (r.y1 - r.y0 + 1) * (r.z1 - r.z0 + 1);
  return Number.isSafeInteger(total) ? total : Number.POSITIVE_INFINITY;
};

const sameRange = (a: CellRange, b: CellRange): boolean =>
  a.x0 === b.x0 &&
  a.x1 === b.x1 &&
  a.y0 === b.y0 &&
  a.y1 === b.y1 &&
  a.z0 === b.z0 &&
  a.z1 === b.z1;

const sameBoxMin = (a: BoxBounds, b: BoxBounds): boolean =>
  a.min[0] === b.min[0] && a.min[1] === b.min[1] && a.min[2] === b.min[2];

const compareBoxKey = (a: BoxBounds, ia: number, b: BoxBounds, ib: number): number => {
  if (a.min[0] !== b.min[0]) return a.min[0] < b.min[0] ? -1 : 1;
  if (a.min[1] !== b.min[1]) return a.min[1] < b.min[1] ? -1 : 1;
  if (a.min[2] !== b.min[2]) return a.min[2] < b.min[2] ? -1 : 1;
  return ia - ib;
};

const lowerBoundKey = (
  boxes: readonly BoxBounds[],
  list: readonly number[],
  box: BoxBounds,
  id: number,
  loInit = 0,
  hiInit = list.length,
): number => {
  let lo = loInit;
  let hi = hiInit;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const k = list[mid]!;
    if (compareBoxKey(boxes[k]!, k, box, id) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};

const findSortedId = (
  boxes: readonly BoxBounds[],
  list: readonly number[],
  id: number,
  oldBox: BoxBounds,
): number => {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const k = list[mid]!;
    if (k === id) return mid;
    if (compareBoxKey(boxes[k]!, k, oldBox, id) < 0) lo = mid + 1;
    else hi = mid;
  }
  return -1;
};

const insertSorted = (boxes: readonly BoxBounds[], list: number[], id: number): void => {
  const pos = lowerBoundKey(boxes, list, boxes[id]!, id);
  if (pos < list.length && list[pos] === id) return;
  list.push(0);
  for (let i = list.length - 1; i > pos; i -= 1) list[i] = list[i - 1]!;
  list[pos] = id;
};

const removeSorted = (
  boxes: readonly BoxBounds[],
  list: number[],
  id: number,
  oldBox: BoxBounds,
): void => {
  const pos = findSortedId(boxes, list, id, oldBox);
  if (pos < 0) return;
  for (let i = pos + 1; i < list.length; i += 1) list[i - 1] = list[i]!;
  list.pop();
};

const repositionSorted = (
  boxes: readonly BoxBounds[],
  list: number[],
  id: number,
  oldBox: BoxBounds,
  newBox: BoxBounds,
): void => {
  const oldPos = findSortedId(boxes, list, id, oldBox);
  if (oldPos < 0) return;
  const dir = compareBoxKey(newBox, id, oldBox, id);
  if (dir === 0) return;
  if (dir < 0) {
    const newPos = lowerBoundKey(boxes, list, newBox, id, 0, oldPos);
    for (let i = oldPos; i > newPos; i -= 1) list[i] = list[i - 1]!;
    list[newPos] = id;
    return;
  }
  const newPos = lowerBoundKey(boxes, list, newBox, id, oldPos + 1, list.length) - 1;
  for (let i = oldPos; i < newPos; i += 1) list[i] = list[i + 1]!;
  list[newPos] = id;
};

const forEachSafeCell = (
  r: CellRange,
  fn: (key: number, cx: number, cy: number, cz: number) => void,
): void => {
  if (!isSafeRange(r)) return;
  for (let cx = r.x0; cx <= r.x1; cx += 1) {
    for (let cy = r.y0; cy <= r.y1; cy += 1) {
      for (let cz = r.z0; cz <= r.z1; cz += 1) {
        fn(cellKey(cx, cy, cz), cx, cy, cz);
      }
    }
  }
};

const addToCellAppend = (cells: Map<number, number[]>, key: number, id: number): void => {
  const bucket = cells.get(key);
  if (bucket) bucket.push(id);
  else cells.set(key, [id]);
};

const addToCellSorted = (
  cells: Map<number, number[]>,
  boxes: readonly BoxBounds[],
  key: number,
  id: number,
): void => {
  const bucket = cells.get(key);
  if (bucket) insertSorted(boxes, bucket, id);
  else cells.set(key, [id]);
};

const insertRange = (grid: SpatialGrid, id: number, r: CellRange): void => {
  forEachSafeCell(r, (key) => addToCellAppend(grid.cells, key, id));
};

const inRange = (cx: number, cy: number, cz: number, r: CellRange): boolean =>
  cx >= r.x0 && cx <= r.x1 && cy >= r.y0 && cy <= r.y1 && cz >= r.z0 && cz <= r.z1;

const insertRangeDiff = (
  grid: SpatialGrid,
  boxes: readonly BoxBounds[],
  id: number,
  oldR: CellRange,
  newR: CellRange,
): void => {
  forEachSafeCell(newR, (key, cx, cy, cz) => {
    if (!inRange(cx, cy, cz, oldR)) addToCellSorted(grid.cells, boxes, key, id);
  });
};

const removeRange = (
  grid: SpatialGrid,
  boxes: readonly BoxBounds[],
  id: number,
  oldBox: BoxBounds,
  oldR: CellRange,
): void => {
  forEachSafeCell(oldR, (key) => {
    const bucket = grid.cells.get(key);
    if (bucket) removeSorted(boxes, bucket, id, oldBox);
  });
};

const repositionRange = (
  grid: SpatialGrid,
  boxes: readonly BoxBounds[],
  id: number,
  oldBox: BoxBounds,
  newBox: BoxBounds,
  oldR: CellRange,
): void => {
  forEachSafeCell(oldR, (key) => {
    const bucket = grid.cells.get(key);
    if (bucket) repositionSorted(boxes, bucket, id, oldBox, newBox);
  });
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

export const buildGroupGrid = (
  boxes: readonly BoxBounds[],
  ids: number[],
  pad: number,
  totalCount: number,
): SpatialGrid => {
  ids.sort((ia, ib) => compareBoxKey(boxes[ia]!, ia, boxes[ib]!, ib));
  const invCell = 1 / computeCellSize(boxes, ids, pad);
  const grid: SpatialGrid = {
    invCell,
    cells: new Map(),
    large: [],
    all: [...ids],
    inLarge: new Uint8Array(totalCount),
    allDirty: false,
  };
  for (const id of ids) {
    const r = boxCellRange(boxes[id]!, invCell, 0);
    if (safeRangeCellCount(r) <= MAX_INSERT_CELLS) {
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
  boxes: readonly BoxBounds[],
  id: number,
  oldBox: BoxBounds,
  newBox: BoxBounds,
): void => {
  const minMoved = !sameBoxMin(oldBox, newBox);
  if (minMoved) grid.allDirty = true;
  if (grid.inLarge[id]) {
    if (minMoved) repositionSorted(boxes, grid.large, id, oldBox, newBox);
    return;
  }
  const oldR = boxCellRange(oldBox, grid.invCell, 0);
  const newR = boxCellRange(newBox, grid.invCell, 0);
  if (safeRangeCellCount(newR) > MAX_INSERT_CELLS) {
    removeRange(grid, boxes, id, oldBox, oldR);
    insertSorted(boxes, grid.large, id);
    grid.inLarge[id] = 1;
    return;
  }
  if (minMoved) repositionRange(grid, boxes, id, oldBox, newBox, oldR);
  if (!sameRange(oldR, newR)) insertRangeDiff(grid, boxes, id, oldR, newR);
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

const scanBucketAll = (scan: ScanState, list: number[], rem: number): number => {
  const { alive, seenMark, stamp, onNeighbor } = scan;
  let left = rem;
  let dst = 0;
  for (let i = 0; i < list.length; i += 1) {
    const k = list[i]!;
    if (!alive[k]) continue;
    if (dst !== i) list[dst] = k;
    dst += 1;
    if (seenMark[k] === stamp) continue;
    seenMark[k] = stamp;
    left -= 1;
    onNeighbor(k);
  }
  list.length = dst;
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
  const pos = lowerBoundKey(scan.boxes, list, scan.boxes[a]!, a);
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

const scanCell = (
  scan: ScanState,
  grid: SpatialGrid,
  cx: number,
  cy: number,
  cz: number,
  a: number,
  rem: number,
): number => {
  const bucket = grid.cells.get(cellKey(cx, cy, cz));
  return bucket ? scanBucketBounded(scan, bucket, a, rem) : rem;
};

const scanGridCells = (
  scan: ScanState,
  grid: SpatialGrid,
  r: CellRange,
  a: number,
  rem: number,
): number => {
  if (!isSafeRange(r)) return rem;
  let left = rem;
  for (let cx = r.x0; cx <= r.x1 && left > 0; cx += 1) {
    for (let cy = r.y0; cy <= r.y1 && left > 0; cy += 1) {
      for (let cz = r.z0; cz <= r.z1 && left > 0; cz += 1) {
        left = scanCell(scan, grid, cx, cy, cz, a, left);
      }
    }
  }
  return left;
};

const syncAllOrder = (grid: SpatialGrid, boxes: readonly BoxBounds[], alive: Uint8Array): void => {
  compactListOrder(grid.all, alive);
  grid.all.sort((ia, ib) => compareBoxKey(boxes[ia]!, ia, boxes[ib]!, ib));
  grid.allDirty = false;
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
  if (safeRangeCellCount(r) <= MAX_QUERY_CELLS) {
    left = scanGridCells(scan, grid, r, a, left);
  } else {
    if (grid.allDirty) syncAllOrder(grid, boxes, alive);
    left = scanBucketBounded(scan, grid.all, a, left);
  }
  if (left > 0 && grid.large.length > 0) {
    scanBucketBounded(scan, grid.large, a, left);
  }
};
