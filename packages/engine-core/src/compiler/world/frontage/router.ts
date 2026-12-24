/**
 * Bounded typed-array A* over one zone's cells. A state is a cell, a heading and how far the run
 * has come, so no two turns lie closer than the bend of the street class. Cost, in eighths of a
 * block: the length of a step, halved on ground already public; a turn as the class counts it; the
 * climb as the length the steepest grade would need for it; the cut or fill under the step, which
 * over water is the whole height of the deck; and nearness to water within the wished distance.
 * Water within the limit is never taken, except straight on to a bridge. Bridges are straight,
 * only over water cells. A step along a street's axis within the spacing of it is blocked, so
 * routes cross and join streets but never run beside them; a route that would double back beside
 * itself is searched again with that stretch blocked.
 */
import {
  CARDINALS,
  crossOffsets,
  fail,
  forEachCrossCell,
  forEachStreetCell,
  gridIndex,
  inGrid,
  lowerMedianBuf,
  relaxBoundedTicks,
  straightRuns,
  waterBeside,
} from './grid';
import type { Bounds2, Cell2, FrontageError, StreetClass, UsableGrid, WalkCell } from './types';

const BRIDGE_LIMIT = 1_000_000;
/** A route searched again after doubling back; each try blocks what doubled. */
const SELF_RETRIES = 4;
const STRIDE = 5; // f, g, state, rLo, rHi
const BLOCK = 8; // cost units in one block
const STEP_UNSET = 0;
const STEP_OK = 1;
const STEP_BRIDGE = 2;
const STEP_BAD = 3;
const CENTRE = 4; // beside the two run bits: 1 << axis

export interface RouteEnds {
  readonly startY?: number;
  readonly goalY?: number;
  /** Pieces of the same path laid before, which this one may only leave, never meet again. */
  readonly behind?: readonly (readonly WalkCell[])[];
}
export interface StepCache {
  readonly loOff: number;
  readonly hiOff: number;
  readonly radius: number;
  readonly state: Uint8Array;
  readonly lo: Int32Array;
  readonly hi: Int32Array;
  readonly target: Int32Array;
  /** The deepest bed under a step over water. */
  readonly bed: Int32Array;
  /** A bit per axis along which a step here comes closer than the spacing to a parallel street. */
  readonly crowded: Uint8Array;
}
export interface RouterWorkspace {
  readonly grid: UsableGrid;
  readonly pubState: Uint8Array; // 0 free, 1 street, 2 plaza
  readonly pubHeight: Int32Array;
  readonly marks: Uint8Array; // a bit per axis a street runs along here, and CENTRE
  readonly maxCutFill: number;
  /** Clear cells between two streets that run side by side. */
  readonly spacing: number;
  /** Cardinal steps from each cell to water, 0 on water. */
  readonly shore: Int32Array;
  /** The ticks of ground not yet public: above water, none below a neighbour's, near streets. */
  readonly lowest: Int32Array;
  readonly highest: Int32Array;
  /** The longest straight run a search counts: the longest bend of any class. */
  readonly runs: number;
  readonly stamp: Uint32Array;
  curStamp: number;
  readonly bestDist: Int32Array;
  readonly parent: Int32Array;
  heapData: Int32Array;
  heapSize: number;
  readonly pushBuf: Int32Array;
  readonly caches: Map<number, StepCache>;
  scratch: Int32Array;
  /** What the searches cost so far. */
  readonly spent: { routes: number; expansions: number };
}
interface Seg {
  readonly ws: RouterWorkspace;
  readonly cache: StepCache;
  readonly street: StreetClass;
  readonly width: number;
  readonly start: Cell2;
  readonly goal: Cell2;
  readonly goalIdx: number;
  readonly goalY?: number;
  readonly banned: Set<number>;
}
interface Acc {
  lo: number;
  hi: number;
  bridge: boolean;
  /** The deepest bed among the water cells. */
  bed: number;
  n: number;
}
const cellAt = (grid: UsableGrid, idx: number): Cell2 => ({
  x: grid.minX + (idx % grid.sizeX),
  z: grid.minZ + Math.floor(idx / grid.sizeX),
});
/** Cardinal steps from every cell to the nearest water; far beyond the grid without any. */
export const shoreDistance = (grid: UsableGrid): Int32Array => {
  const out = new Int32Array(grid.sizeX * grid.sizeZ).fill(BRIDGE_LIMIT);
  const queue: number[] = [];
  grid.water.forEach((wet, i) => {
    if (wet === 0) return;
    out[i] = 0;
    queue.push(i);
  });
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head]!;
    const { x, z } = cellAt(grid, i);
    for (const { dx, dz } of CARDINALS) {
      if (!inGrid(grid, x + dx, z + dz)) continue;
      const n = gridIndex(grid, x + dx, z + dz);
      if (out[n]! <= out[i]! + 1) continue;
      out[n] = out[i]! + 1;
      queue.push(n);
    }
  }
  return out;
};
export const createRouterWorkspace = (
  grid: UsableGrid,
  maxCutFill: number,
  spacing: number,
  runs: number,
): RouterWorkspace => {
  const total = grid.sizeX * grid.sizeZ;
  const count = total * 4 * runs;
  return {
    grid,
    pubState: new Uint8Array(total),
    pubHeight: new Int32Array(total),
    marks: new Uint8Array(total),
    maxCutFill,
    spacing,
    shore: shoreDistance(grid),
    lowest: new Int32Array(total).map((_, i) => {
      const { x, z } = cellAt(grid, i);
      const deck = grid.water[i] !== 0 ? grid.waterLevelTicks[i]! + 1 : -BRIDGE_LIMIT;
      return Math.max(deck, waterBeside(grid, x, z));
    }),
    highest: new Int32Array(total).fill(BRIDGE_LIMIT),
    runs,
    stamp: new Uint32Array(count),
    curStamp: 0,
    bestDist: new Int32Array(count),
    parent: new Int32Array(count),
    heapData: new Int32Array(Math.max(256, grid.sizeX * 4) * STRIDE),
    heapSize: 0,
    pushBuf: new Int32Array(STRIDE),
    caches: new Map(),
    scratch: new Int32Array(25),
    spent: { routes: 0, expansions: 0 },
  };
};
/** Spreads the street mark of cell `i` over every cell whose cross-section comes too close. */
const widen = (ws: RouterWorkspace, c: StepCache, i: number, axis: number): void => {
  const { x, z } = cellAt(ws.grid, i);
  for (let k = c.loOff - ws.spacing; k <= c.hiOff + ws.spacing; k += 1) {
    const cx = axis === 0 ? x : x - k;
    const cz = axis === 0 ? z - k : z;
    if (inGrid(ws.grid, cx, cz)) c.crowded[gridIndex(ws.grid, cx, cz)]! |= 1 << axis;
  }
};
const getStepCache = (ws: RouterWorkspace, width: number): StepCache => {
  const hit = ws.caches.get(width);
  if (hit) return hit;
  const { lo: loOff, hi: hiOff } = crossOffsets(width);
  if (width * width > ws.scratch.length) ws.scratch = new Int32Array(width * width);
  const n = ws.grid.sizeX * ws.grid.sizeZ * 3;
  const c: StepCache = {
    loOff,
    hiOff,
    radius: Math.max(Math.abs(loOff), hiOff) + 1,
    state: new Uint8Array(n),
    lo: new Int32Array(n),
    hi: new Int32Array(n),
    target: new Int32Array(n),
    bed: new Int32Array(n),
    crowded: new Uint8Array(ws.marks.length),
  };
  ws.marks.forEach((mark, i) => {
    if ((mark & 1) !== 0) widen(ws, c, i, 0);
    if ((mark & 2) !== 0) widen(ws, c, i, 1);
  });
  ws.caches.set(width, c);
  return c;
};
const invalidateStepCaches = (ws: RouterWorkspace, x: number, z: number): void => {
  const { minX, minZ, sizeX, sizeZ } = ws.grid;
  for (const c of ws.caches.values()) {
    const z1 = Math.min(sizeZ - 1, z - minZ + c.radius);
    const x0 = Math.max(0, x - minX - c.radius);
    const x1 = Math.min(sizeX - 1, x - minX + c.radius);
    for (let rz = Math.max(0, z - minZ - c.radius); rz <= z1; rz += 1) {
      for (let b = (rz * sizeX + x0) * 3, rx = x0; rx <= x1; rx += 1, b += 3) {
        c.state[b] = c.state[b + 1] = c.state[b + 2] = 0;
      }
    }
  }
};
const hLess = (d: Int32Array, i: number, j: number): boolean => {
  const a = i * STRIDE;
  const b = j * STRIDE;
  return (d[a]! - d[b]! || d[a + 2]! - d[b + 2]!) < 0;
};
const hSwap = (d: Int32Array, i: number, j: number): void => {
  for (let a = i * STRIDE, b = j * STRIDE, k = 0; k < STRIDE; k += 1) {
    const t = d[a + k]!;
    d[a + k] = d[b + k]!;
    d[b + k] = t;
  }
};
const hPush = (ws: RouterWorkspace): void => {
  if ((ws.heapSize + 1) * STRIDE > ws.heapData.length) {
    const next = new Int32Array(ws.heapData.length * 2);
    next.set(ws.heapData);
    ws.heapData = next;
  }
  let i = ws.heapSize++;
  ws.heapData.set(ws.pushBuf, i * STRIDE);
  while (i > 0 && hLess(ws.heapData, i, (i - 1) >> 1)) {
    hSwap(ws.heapData, i, (i - 1) >> 1);
    i = (i - 1) >> 1;
  }
};
const hPop = (ws: RouterWorkspace): void => {
  if (--ws.heapSize === 0) return;
  hSwap(ws.heapData, 0, ws.heapSize);
  for (let i = 0; ;) {
    const l = i * 2 + 1;
    const m0 = l < ws.heapSize && hLess(ws.heapData, l, i) ? l : i;
    const m = l + 1 < ws.heapSize && hLess(ws.heapData, l + 1, m0) ? l + 1 : m0;
    if (m === i) break;
    hSwap(ws.heapData, i, m);
    i = m;
  }
};
/** Makes (x, z) public ground at tick `y`: its neighbours stay within one tick of it. */
const publish = (ws: RouterWorkspace, x: number, z: number, state: 1 | 2, y: number): void => {
  const i = gridIndex(ws.grid, x, z);
  ws.pubState[i] = state;
  ws.pubHeight[i] = y;
  for (const { dx, dz } of CARDINALS) {
    if (!inGrid(ws.grid, x + dx, z + dz)) continue;
    const n = gridIndex(ws.grid, x + dx, z + dz);
    ws.lowest[n] = Math.max(ws.lowest[n]!, y - 1);
    ws.highest[n] = Math.min(ws.highest[n]!, y + 1);
  }
  invalidateStepCaches(ws, x, z);
};
/** Publishes a routed piece to later searches; false (and nothing stamped) on unusable ground. */
export const stampStreet = (
  ws: RouterWorkspace,
  line: readonly WalkCell[],
  width: number,
): boolean => {
  const { grid, pubState, marks } = ws;
  const { lo, hi } = crossOffsets(width);
  let usable = true;
  forEachStreetCell(line, lo, hi, (x, z) => {
    if (!inGrid(grid, x, z)) usable = false;
    else {
      const i = gridIndex(grid, x, z);
      if (pubState[i] === 0 && grid.water[i] === 0 && grid.usable[i] !== 1) usable = false;
    }
  });
  if (!usable) return false;
  forEachStreetCell(line, lo, hi, (x, z, at) => {
    if (pubState[gridIndex(grid, x, z)] === 0) publish(ws, x, z, 1, at.y);
  });
  for (const c of line) marks[gridIndex(grid, c.x, c.z)]! |= CENTRE;
  for (const r of straightRuns(line, width)) {
    for (const c of line.slice(r.first, r.last + 1)) {
      forEachCrossCell(c.x, c.z, r.axis, false, lo, hi, (x, z) => {
        const i = gridIndex(grid, x, z);
        if (pubState[i] === 2 || (marks[i]! & (1 << r.axis)) !== 0) return;
        marks[i]! |= 1 << r.axis;
        for (const cache of ws.caches.values()) widen(ws, cache, i, r.axis);
      });
    }
  }
  return true;
};
export const stampPlaza = (ws: RouterWorkspace, bounds: Bounds2, y: number): void => {
  for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) {
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) publish(ws, x, z, 2, y);
  }
};
/** A centerline is shared only for one street width next to the start or the goal. */
const blocked = (s: Seg, x: number, z: number, axis: number): boolean => {
  const i = gridIndex(s.ws.grid, x, z);
  if (s.banned.has(i)) return true;
  const near = (p: Cell2) => Math.max(Math.abs(x - p.x), Math.abs(z - p.z)) < s.width;
  if ((s.ws.marks[i]! & CENTRE) !== 0 && (near(s.start) || near(s.goal))) return false;
  return (s.cache.crowded[i]! & (1 << axis)) !== 0;
};
/** Cells of the later of two stretches of one route that run side by side. */
const doublingBack = (s: Seg, cells: readonly WalkCell[]): number[] => {
  const runs = straightRuns(cells, s.width);
  for (let j = 1; j < runs.length; j += 1) {
    const b = runs[j]!;
    for (const a of runs.slice(0, j)) {
      if (a.axis !== b.axis || Math.abs(a.lat - b.lat) - s.width >= s.ws.spacing) continue;
      const from = Math.max(a.from, b.from);
      const to = Math.min(a.to, b.to);
      if (to - from < 1) continue;
      return cells
        .slice(b.first, b.last + 1)
        .filter((c) => (b.axis === 0 ? c.x : c.z) >= from && (b.axis === 0 ? c.x : c.z) <= to)
        .map((c) => gridIndex(s.ws.grid, c.x, c.z))
        .filter((i) => i !== s.goalIdx && i !== gridIndex(s.ws.grid, s.start.x, s.start.z));
    }
  }
  return [];
};
/** Grid cells the strips of `pieces` cover, further than one width from `start`. */
const ownCells = (ws: RouterWorkspace, width: number, start: Cell2, ends?: RouteEnds) => {
  const out = new Set<number>();
  const { lo, hi } = crossOffsets(width);
  for (const piece of ends?.behind ?? []) {
    forEachStreetCell(piece, lo, hi, (x, z) => {
      if (Math.max(Math.abs(x - start.x), Math.abs(z - start.z)) >= width)
        out.add(gridIndex(ws.grid, x, z));
    });
  }
  return out;
};
const clamp = (acc: Acc, lo: number, hi: number): boolean => {
  if (lo > acc.lo) acc.lo = lo;
  if (hi < acc.hi) acc.hi = hi;
  return acc.lo <= acc.hi;
};
const evalCell = (ws: RouterWorkspace, x: number, z: number, acc: Acc): boolean => {
  const { grid, pubState, pubHeight, maxCutFill, scratch } = ws;
  if (!inGrid(grid, x, z)) return false;
  const idx = gridIndex(grid, x, z);
  if (pubState[idx] !== 0) {
    scratch[acc.n++] = pubHeight[idx]!;
    return clamp(acc, pubHeight[idx]!, pubHeight[idx]!);
  }
  if (!clamp(acc, ws.lowest[idx]!, ws.highest[idx]!)) return false;
  if (grid.water[idx] !== 0) {
    acc.bridge = true;
    acc.bed = Math.min(acc.bed, grid.heightTicks[idx]!);
    return true;
  }
  if (grid.usable[idx] !== 1) return false;
  const gy = grid.heightTicks[idx]!;
  scratch[acc.n++] = gy;
  return clamp(acc, gy - maxCutFill, gy + maxCutFill);
};
const ensureStep = (ws: RouterWorkspace, c: StepCache, cx: number, cz: number, mode: number) => {
  const slot = gridIndex(ws.grid, cx, cz) * 3 + mode;
  if (c.state[slot] !== STEP_UNSET) return slot;
  const acc: Acc = {
    lo: -BRIDGE_LIMIT,
    hi: BRIDGE_LIMIT,
    bridge: false,
    bed: BRIDGE_LIMIT,
    n: 0,
  };
  const ok = forEachCrossCell(cx, cz, mode, mode === 2, c.loOff, c.hiOff, (x, z) =>
    evalCell(ws, x, z, acc),
  );
  if (!ok || (acc.bridge && mode === 2)) {
    c.state[slot] = STEP_BAD;
    return slot;
  }
  const t = acc.n > 0 ? lowerMedianBuf(ws.scratch, acc.n) : acc.lo; // all water: lie low
  c.state[slot] = acc.bridge ? STEP_BRIDGE : STEP_OK;
  c.lo[slot] = acc.lo;
  c.hi[slot] = acc.hi;
  c.target[slot] = Math.min(acc.hi, Math.max(acc.lo, t));
  c.bed[slot] = acc.bed;
  return slot;
};
export const canStep = (ws: RouterWorkspace, width: number, c: Cell2, axis: number): boolean => {
  const cache = getStepCache(ws, width);
  return cache.state[ensureStep(ws, cache, c.x, c.z, axis)] === STEP_OK;
};
const push = (ws: RouterWorkspace, nst: number, rLo: number, rHi: number, h: number): void => {
  ws.pushBuf.set([ws.bestDist[nst]! + h, ws.bestDist[nst]!, nst, rLo, rHi]);
  hPush(ws);
};
/** A state is `cell * 4 * runs + heading * runs + run - 1`. */
const cellOf = (ws: RouterWorkspace, st: number): number => Math.floor(st / (4 * ws.runs));
const headingOf = (ws: RouterWorkspace, st: number): number => Math.floor(st / ws.runs) & 3;
const stateOf = (ws: RouterWorkspace, cell: number, heading: number, run: number): number =>
  (cell * 4 + heading) * ws.runs + run - 1;
/** Water straight on or straight back within the limit: the step belongs to a crossing. */
const bridging = (s: Seg, x: number, z: number, heading: number): boolean => {
  const { dx, dz } = CARDINALS[heading]!;
  const { grid } = s.ws;
  for (let k = -s.street.shoreLimit; k <= s.street.shoreLimit; k += 1) {
    const [cx, cz] = [x + dx * k, z + dz * k];
    if (inGrid(grid, cx, cz) && grid.water[gridIndex(grid, cx, cz)] !== 0) return true;
  }
  return false;
};
/** Whether a dry cell of the travel way comes nearer to water than the class allows. */
export const tooNear = (
  grid: UsableGrid,
  shore: Int32Array,
  { width, shoreLimit }: StreetClass,
  { x, z }: Cell2,
  alongX: boolean,
): boolean => {
  const { lo, hi } = crossOffsets(width);
  for (let k = lo; k <= hi; k += 1) {
    const [cx, cz] = alongX ? [x, z + k] : [x + k, z];
    if (!inGrid(grid, cx, cz)) continue;
    const i = gridIndex(grid, cx, cz);
    if (grid.water[i] === 0 && shore[i]! <= shoreLimit) return true;
  }
  return false;
};
/**
 * Cells of a route that come near water without crossing it: the clearance is given up only on
 * the straight way onto a bridge and off it.
 */
const coasting = (s: Seg, cells: readonly WalkCell[]): number[] => {
  const { grid, pubState, shore } = s.ws;
  const tight = cells.map((c, i) => {
    const a = cells[i - 1] ?? c;
    const b = cells[i + 1] ?? c;
    const own = pubState[gridIndex(grid, c.x, c.z)] === 0;
    return own && tooNear(grid, shore, s.street, c, a.x !== b.x);
  });
  const wet = (i: number) => {
    const c = cells[i];
    return c !== undefined && grid.water[gridIndex(grid, c.x, c.z)] !== 0;
  };
  const crosses = (from: number, step: number) => {
    let i = from;
    while (tight[i] && !wet(i)) i += step;
    return wet(i);
  };
  return cells.flatMap((c, i) =>
    tight[i] && !wet(i) && !crosses(i, -1) && !crosses(i, 1) ? [gridIndex(grid, c.x, c.z)] : [],
  );
};
/** What one step costs, in eighths of a block of street; `bed` is given for a step on a deck. */
const stepCost = (
  s: Seg,
  ni: number,
  deck: number,
  rise: number,
  turn: boolean,
  bed: number | undefined,
): number => {
  const { ws, street } = s;
  const turning = turn ? BLOCK * street.turnCost : 0;
  // A tick is half a block: its climb costs 0.5 / grade blocks, its earth half a block.
  const climbing = Math.round((rise * BLOCK) / (2 * street.grade));
  if (ws.pubState[ni] !== 0) return BLOCK / 2 + turning + climbing;
  if (bed !== undefined) {
    // A deck is a block of building over the way itself, and its piers reach the bed.
    return BLOCK + turning + climbing + BLOCK + (Math.max(0, deck - bed) * BLOCK) / 2;
  }
  const earth = (Math.abs(deck - ws.grid.heightTicks[ni]!) * BLOCK) / 2;
  const near = street.shoreWish + 1 - ws.shore[ni]!;
  const coast = near > 0 ? Math.round((BLOCK * near) / (street.shoreWish + 1)) : 0;
  return BLOCK + turning + climbing + earth + coast;
};
const tryDir = (s: Seg, cur: readonly number[], cx: number, cz: number, nd: number): void => {
  const { ws, cache } = s;
  const g = cur[1]!;
  const st = cur[2]!;
  const rLo = cur[3]!;
  const rHi = cur[4]!;
  const run = (st % ws.runs) + 1;
  const turn = nd !== headingOf(ws, st);
  if (turn) {
    if (run < s.street.bend) return;
    const cs = ensureStep(ws, cache, cx, cz, 2);
    if (cache.state[cs] !== STEP_OK || cache.hi[cs]! < rLo || cache.lo[cs]! > rHi) return;
  }
  const nx = cx + CARDINALS[nd]!.dx;
  const nz = cz + CARDINALS[nd]!.dz;
  if (!inGrid(ws.grid, nx, nz)) return;
  if (blocked(s, nx, nz, nd & 1) || (turn && blocked(s, cx, cz, nd & 1))) return;
  const ni = gridIndex(ws.grid, nx, nz);
  const ns = ensureStep(ws, cache, nx, nz, nd & 1);
  const br = cache.state[ns] === STEP_BRIDGE;
  if (cache.state[ns] !== STEP_OK && !(br && ni !== s.goalIdx && !turn)) return;
  const alongX = CARDINALS[nd]!.dx !== 0;
  const near = tooNear(ws.grid, ws.shore, s.street, { x: nx, z: nz }, alongX);
  if (ws.pubState[ni] === 0 && near && !bridging(s, nx, nz, nd)) return;
  let nLo = Math.max(cache.lo[ns]!, rLo - 1);
  let nHi = Math.min(cache.hi[ns]!, rHi + 1);
  if (ni === s.goalIdx && s.goalY !== undefined) {
    nLo = Math.max(nLo, s.goalY);
    nHi = Math.min(nHi, s.goalY);
  }
  if (nLo > nHi) return;
  const rise = Math.max(0, cache.lo[ns]! - rHi, rLo - cache.hi[ns]!);
  const deck = Math.min(nHi, Math.max(nLo, cache.target[ns]!));
  const ng = g + stepCost(s, ni, deck, rise, turn, br ? cache.bed[ns]! : undefined);
  const next = stateOf(ws, ni, nd, turn ? 1 : Math.min(run + 1, ws.runs));
  if (ws.stamp[next] === ws.curStamp && ng >= ws.bestDist[next]!) return;
  ws.stamp[next] = ws.curStamp;
  ws.bestDist[next] = ng;
  ws.parent[next] = st;
  push(ws, next, nLo, nHi, (Math.abs(nx - s.goal.x) + Math.abs(nz - s.goal.z)) * (BLOCK / 2));
};
/**
 * Keeps overlapping cross-sections near a turn within a 1-tick band to prevent 2-tick cliffs.
 * The corners with the least room are laid first, each in the band nearest its ground that still
 * lets the whole route climb one tick a cell; false when a corner has none.
 */
const clampCornerBand = (
  headings: readonly number[],
  los: number[],
  his: number[],
  tgt: readonly number[],
  rad: number,
): boolean => {
  const corners = [...headings.keys()].flatMap((i) => {
    if (i + 1 >= headings.length || headings[i] === headings[i + 1]) return [];
    const j0 = Math.max(0, i - rad);
    const j1 = Math.min(headings.length - 1, i + rad);
    const room = Math.min(...his.slice(j0, j1 + 1)) - Math.max(...los.slice(j0, j1 + 1));
    return [{ i, j0, j1, room }];
  });
  for (const { i, j0, j1 } of corners.sort((a, b) => a.room - b.room || a.i - b.i)) {
    const most = Math.max(...los.slice(j0, j1 + 1));
    const least = Math.min(...his.slice(j0, j1 + 1));
    const within = (values: number[], at: (v: number) => number) =>
      values.map((v, j) => (j < j0 || j > j1 ? v : at(v)));
    const bands = Array.from({ length: Math.max(0, least - most + 2) }, (_, k) => most - 1 + k);
    bands.sort((a, b) => Math.abs(a - tgt[i]!) - Math.abs(b - tgt[i]!) || a - b);
    let laid = false;
    for (const band of bands) {
      const lo = within(los, (v) => Math.max(v, band));
      const hi = within(his, (v) => Math.min(v, band + 1));
      if (relaxBoundedTicks(lo, hi, tgt) === null) continue;
      los.splice(0, los.length, ...lo);
      his.splice(0, his.length, ...hi);
      laid = true;
      break;
    }
    if (!laid) return false;
  }
  return true;
};
/** The heights of a found route; where no ticks fit, the cells it turns on. */
const rebuild = (
  s: Seg,
  goalSt: number,
  startY?: number,
): { cells: WalkCell[] } | { turns: number[] } => {
  const { ws, cache } = s;
  const rev: number[] = [];
  for (let st = goalSt; st >= 0; st = ws.parent[st]!) rev.push(st);
  rev.reverse();
  const los: number[] = [];
  const his: number[] = [];
  const tgt: number[] = [];
  const pts: Cell2[] = [];
  for (let i = 0; i < rev.length; i += 1) {
    const dir = headingOf(ws, rev[i]!);
    const { x, z } = cellAt(ws.grid, cellOf(ws, rev[i]!));
    const turns = i > 0 && i + 1 < rev.length && dir !== headingOf(ws, rev[i + 1]!);
    const mode = turns ? 2 : dir & 1;
    const slot = ensureStep(ws, cache, x, z, mode);
    let lo = cache.lo[slot]!;
    let hi = cache.hi[slot]!;
    const fixed = i === 0 ? startY : i === rev.length - 1 ? s.goalY : undefined;
    if (fixed !== undefined) {
      lo = Math.max(lo, fixed);
      hi = Math.min(hi, fixed);
    }
    los.push(lo);
    his.push(hi);
    tgt.push(cache.target[slot]!);
    pts.push({ x, z });
  }
  const headings = rev.map((st) => headingOf(ws, st));
  const rad = Math.max(Math.abs(cache.loOff), cache.hiOff) + 1;
  const laid = clampCornerBand(headings, los, his, tgt, rad);
  const ticks = laid ? relaxBoundedTicks(los, his, tgt) : null;
  if (ticks) return { cells: pts.map((p, i) => ({ x: p.x, z: p.z, y: ticks[i]! })) };
  const turned = pts.filter((_, i) => i > 0 && headings[i] !== headings[i + 1]);
  return { turns: turned.slice(0, -1).map((p) => gridIndex(ws.grid, p.x, p.z)) };
};
const search = (s: Seg, startY?: number): number => {
  const { ws, cache, start } = s;
  ws.curStamp += 1;
  ws.heapSize = 0;
  ws.spent.routes += 1;
  const sIdx = gridIndex(ws.grid, start.x, start.z);
  const h0 = (Math.abs(start.x - s.goal.x) + Math.abs(start.z - s.goal.z)) * (BLOCK / 2);
  for (let d = 0; d < 4; d += 1) {
    const slot = ensureStep(ws, cache, start.x, start.z, d & 1);
    if (cache.state[slot] !== STEP_OK) continue;
    const sLo = startY !== undefined ? Math.max(cache.lo[slot]!, startY) : cache.lo[slot]!;
    const sHi = startY !== undefined ? Math.min(cache.hi[slot]!, startY) : cache.hi[slot]!;
    if (sLo > sHi) continue;
    const st = stateOf(ws, sIdx, d, ws.runs);
    ws.stamp[st] = ws.curStamp;
    ws.bestDist[st] = 0;
    ws.parent[st] = -1;
    push(ws, st, sLo, sHi, h0);
  }
  const cur = [0, 0, 0, 0, 0];
  while (ws.heapSize > 0) {
    for (let k = 0; k < STRIDE; k += 1) cur[k] = ws.heapData[k]!;
    hPop(ws);
    const st = cur[2]!;
    if (cur[1] !== ws.bestDist[st]) continue;
    ws.spent.expansions += 1;
    const idx = cellOf(ws, st);
    if (idx === s.goalIdx) return st;
    const { x: cx, z: cz } = cellAt(ws.grid, idx);
    const heading = headingOf(ws, st);
    const onBr = cache.state[ensureStep(ws, cache, cx, cz, heading & 1)] === STEP_BRIDGE;
    for (let nd = 0; nd < 4; nd += 1)
      if ((nd ^ 2) !== heading && (!onBr || nd === heading)) tryDir(s, cur, cx, cz, nd);
  }
  return -1;
};
/** A route of one street class between two cells, or why there is none. */
export const routeSegment = (
  ws: RouterWorkspace,
  pathId: string,
  start: Cell2,
  goal: Cell2,
  street: StreetClass,
  ends?: RouteEnds,
): { ok: true; cells: WalkCell[] } | { ok: false; error: FrontageError } => {
  const { width } = street;
  if (!inGrid(ws.grid, start.x, start.z) || !inGrid(ws.grid, goal.x, goal.z))
    return fail('invalid_input', 'bounds', { pathId });
  const cache = getStepCache(ws, width);
  const seg: Seg = {
    ws,
    cache,
    street,
    width,
    start,
    goal,
    goalIdx: gridIndex(ws.grid, goal.x, goal.z),
    goalY: ends?.goalY,
    banned: ownCells(ws, width, start, ends),
  };
  let why = 'no_legal_route';
  for (let attempt = 0; attempt <= SELF_RETRIES; attempt += 1) {
    const goalSt = search(seg, ends?.startY);
    if (goalSt < 0) break;
    const found = rebuild(seg, goalSt, ends?.startY);
    const cells = 'cells' in found ? found.cells : null;
    // What a route may not do is found on the whole of it; the next search keeps off those cells.
    const bad = cells ? [...doublingBack(seg, cells), ...coasting(seg, cells)] : [];
    if (cells && bad.length === 0) return { ok: true, cells };
    if ('turns' in found) {
      why = 'path_slope';
      if (found.turns.length === 0) break;
      bad.push(...found.turns);
    }
    for (const i of bad) seg.banned.add(i);
  }
  return fail('slope', why, { pathId });
};
