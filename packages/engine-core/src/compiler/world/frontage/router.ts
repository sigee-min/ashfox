/**
 * Bounded typed-array A* router with land-first straight water-mask bridge fallback.
 * Cost: (weightedDist, climb, bends, state); new land=2, public=1, bridge=+BRIDGE_PENALTY.
 * Bridges are straight (no turns on water), only over water cells, and only when no land route
 * exists or land length exceeds BRIDGE_DETOUR_FACTOR * bridge length.
 * A step along a street's axis within STREET_GAP of it is blocked, so routes cross and join
 * streets but never run beside them; a route that would double back beside itself is searched
 * again with that stretch blocked.
 */
import {
  BRIDGE_DETOUR_FACTOR,
  CARDINALS,
  STREET_GAP,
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
import type { Bounds2, Cardinal, Cell2, FrontageError, UsableGrid, WalkCell } from './types';

const BRIDGE_LIMIT = 1_000_000;
const BRIDGE_PENALTY = 6;
const SELF_RETRIES = 4;
const STRIDE = 7; // f, g, climb, bends, state, rLo, rHi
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
  /** A bit per axis along which a step here comes closer than STREET_GAP to a parallel street. */
  readonly crowded: Uint8Array;
}
export interface RouterWorkspace {
  readonly grid: UsableGrid;
  readonly pubState: Uint8Array; // 0 free, 1 street, 2 plaza
  readonly pubHeight: Int32Array;
  readonly marks: Uint8Array; // a bit per axis a street runs along here, and CENTRE
  readonly maxCutFill: number;
  /** The ticks of ground not yet public: above water, none below a neighbour's, near streets. */
  readonly lowest: Int32Array;
  readonly highest: Int32Array;
  readonly stamp: Uint32Array;
  curStamp: number;
  readonly bestDist: Int32Array;
  readonly bestClimb: Int32Array;
  readonly bestBends: Int32Array;
  readonly parent: Int32Array;
  heapData: Int32Array;
  heapSize: number;
  readonly pushBuf: Int32Array;
  readonly caches: Map<number, StepCache>;
  scratch: Int32Array;
}
interface Seg {
  readonly ws: RouterWorkspace;
  readonly cache: StepCache;
  readonly allowBridge: boolean;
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
  n: number;
}
const cellAt = (grid: UsableGrid, idx: number): Cell2 => ({
  x: grid.minX + (idx % grid.sizeX),
  z: grid.minZ + Math.floor(idx / grid.sizeX),
});
export const createRouterWorkspace = (grid: UsableGrid, maxCutFill: number): RouterWorkspace => {
  const total = grid.sizeX * grid.sizeZ;
  const count = total * 4;
  return {
    grid,
    pubState: new Uint8Array(total),
    pubHeight: new Int32Array(total),
    marks: new Uint8Array(total),
    maxCutFill,
    lowest: new Int32Array(total).map((_, i) => {
      const { x, z } = cellAt(grid, i);
      const deck = grid.water[i] !== 0 ? grid.waterLevelTicks[i]! + 1 : -BRIDGE_LIMIT;
      return Math.max(deck, waterBeside(grid, x, z));
    }),
    highest: new Int32Array(total).fill(BRIDGE_LIMIT),
    stamp: new Uint32Array(count),
    curStamp: 0,
    bestDist: new Int32Array(count),
    bestClimb: new Int32Array(count),
    bestBends: new Int32Array(count),
    parent: new Int32Array(count),
    heapData: new Int32Array(Math.max(256, grid.sizeX * 4) * STRIDE),
    heapSize: 0,
    pushBuf: new Int32Array(STRIDE),
    caches: new Map(),
    scratch: new Int32Array(25),
  };
};
/** Spreads the street mark of cell `i` over every cell whose cross-section comes too close. */
const widen = (ws: RouterWorkspace, c: StepCache, i: number, axis: number): void => {
  const { x, z } = cellAt(ws.grid, i);
  for (let k = c.loOff - STREET_GAP; k <= c.hiOff + STREET_GAP; k += 1) {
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
  return (
    (d[a]! - d[b]! || d[a + 2]! - d[b + 2]! || d[a + 3]! - d[b + 3]! || d[a + 4]! - d[b + 4]!) < 0
  );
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
      if (a.axis !== b.axis || Math.abs(a.lat - b.lat) - s.width >= STREET_GAP) continue;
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
  const acc: Acc = { lo: -BRIDGE_LIMIT, hi: BRIDGE_LIMIT, bridge: false, n: 0 };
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
  return slot;
};
export const canStep = (ws: RouterWorkspace, width: number, c: Cell2, axis: number): boolean => {
  const cache = getStepCache(ws, width);
  return cache.state[ensureStep(ws, cache, c.x, c.z, axis)] === STEP_OK;
};
const push = (ws: RouterWorkspace, nst: number, rLo: number, rHi: number, h: number): void => {
  ws.pushBuf.set([
    ws.bestDist[nst]! + h,
    ws.bestDist[nst]!,
    ws.bestClimb[nst]!,
    ws.bestBends[nst]!,
    nst,
    rLo,
    rHi,
  ]);
  hPush(ws);
};
const tryDir = (s: Seg, cur: readonly number[], cx: number, cz: number, nd: number): void => {
  const { ws, cache } = s;
  const g = cur[1]!;
  const climb = cur[2]!;
  const bends = cur[3]!;
  const st = cur[4]!;
  const rLo = cur[5]!;
  const rHi = cur[6]!;
  const turn = nd !== (st & 3);
  if (turn) {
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
  if (cache.state[ns] !== STEP_OK && !(br && s.allowBridge && ni !== s.goalIdx && !turn)) return;
  let nLo = Math.max(cache.lo[ns]!, rLo - 1);
  let nHi = Math.min(cache.hi[ns]!, rHi + 1);
  if (ni === s.goalIdx && s.goalY !== undefined) {
    nLo = Math.max(nLo, s.goalY);
    nHi = Math.min(nHi, s.goalY);
  }
  if (nLo > nHi) return;
  const ng = g + (ws.pubState[ni] !== 0 ? 1 : 2) + (br ? BRIDGE_PENALTY : 0);
  const nc = climb + Math.max(0, cache.lo[ns]! - rHi, rLo - cache.hi[ns]!);
  const nbn = bends + (turn ? 1 : 0);
  const nst = ni * 4 + nd;
  if (
    ws.stamp[nst] === ws.curStamp &&
    (ng - ws.bestDist[nst]! || nc - ws.bestClimb[nst]! || nbn - ws.bestBends[nst]!) >= 0
  )
    return;
  ws.stamp[nst] = ws.curStamp;
  ws.bestDist[nst] = ng;
  ws.bestClimb[nst] = nc;
  ws.bestBends[nst] = nbn;
  ws.parent[nst] = st;
  push(ws, nst, nLo, nHi, (Math.abs(nx - s.goal.x) + Math.abs(nz - s.goal.z)) * 2);
};
/** Keeps overlapping cross-sections near a turn within a 1-tick band to prevent 2-tick cliffs. */
const clampCornerBand = (
  rev: number[],
  los: number[],
  his: number[],
  tgt: number[],
  rad: number,
) => {
  const fits = (j0: number, j1: number, b: number) => {
    for (let j = j0; j <= j1; j += 1)
      if (Math.max(los[j]!, b) > Math.min(his[j]!, b + 1)) return false;
    return true;
  };
  for (let i = 0; i + 1 < rev.length; i += 1) {
    if ((rev[i]! & 3) === (rev[i + 1]! & 3)) continue;
    const j0 = Math.max(0, i - rad);
    const j1 = Math.min(rev.length - 1, i + rad);
    let maxLo = -BRIDGE_LIMIT;
    let minHi = BRIDGE_LIMIT;
    for (let j = j0; j <= j1; j += 1) {
      maxLo = Math.max(maxLo, los[j]!);
      minHi = Math.min(minHi, his[j]!);
    }
    const base = Math.max(maxLo - 1, Math.min(minHi, tgt[i]!));
    const pick = [base, base - 1, base + 1].find((b) => fits(j0, j1, b));
    for (let j = j0; j <= j1; j += 1) {
      los[j] = Math.max(los[j]!, pick ?? maxLo);
      his[j] = Math.min(his[j]!, pick !== undefined ? pick + 1 : minHi);
    }
  }
};
const rebuild = (s: Seg, goalSt: number, startY?: number): WalkCell[] | null => {
  const { ws, cache } = s;
  const rev: number[] = [];
  for (let st = goalSt; st >= 0; st = ws.parent[st]!) rev.push(st);
  rev.reverse();
  const los: number[] = [];
  const his: number[] = [];
  const tgt: number[] = [];
  const pts: Cell2[] = [];
  for (let i = 0; i < rev.length; i += 1) {
    const dir = rev[i]! & 3;
    const { x, z } = cellAt(ws.grid, rev[i]! >> 2);
    const mode = i > 0 && i + 1 < rev.length && dir !== (rev[i + 1]! & 3) ? 2 : dir & 1;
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
  clampCornerBand(rev, los, his, tgt, Math.max(Math.abs(cache.loOff), cache.hiOff) + 1);
  const ticks = relaxBoundedTicks(los, his, tgt);
  return ticks ? pts.map((p, i) => ({ x: p.x, z: p.z, y: ticks[i]! })) : null;
};
const search = (s: Seg, startY?: number): number => {
  const { ws, cache, start } = s;
  ws.curStamp += 1;
  ws.heapSize = 0;
  const sIdx = gridIndex(ws.grid, start.x, start.z);
  const h0 = (Math.abs(start.x - s.goal.x) + Math.abs(start.z - s.goal.z)) * 2;
  for (let d = 0; d < 4; d += 1) {
    const slot = ensureStep(ws, cache, start.x, start.z, d & 1);
    if (cache.state[slot] !== STEP_OK) continue;
    const sLo = startY !== undefined ? Math.max(cache.lo[slot]!, startY) : cache.lo[slot]!;
    const sHi = startY !== undefined ? Math.min(cache.hi[slot]!, startY) : cache.hi[slot]!;
    if (sLo > sHi) continue;
    const st = sIdx * 4 + d;
    ws.stamp[st] = ws.curStamp;
    ws.bestDist[st] = ws.bestClimb[st] = ws.bestBends[st] = 0;
    ws.parent[st] = -1;
    push(ws, st, sLo, sHi, h0);
  }
  const cur = [0, 0, 0, 0, 0, 0, 0];
  while (ws.heapSize > 0) {
    for (let k = 0; k < STRIDE; k += 1) cur[k] = ws.heapData[k]!;
    hPop(ws);
    const st = cur[4]!;
    if (cur[1] !== ws.bestDist[st] || cur[2] !== ws.bestClimb[st] || cur[3] !== ws.bestBends[st])
      continue;
    const idx = st >> 2;
    if (idx === s.goalIdx) return st;
    const { x: cx, z: cz } = cellAt(ws.grid, idx);
    const onBr = cache.state[ensureStep(ws, cache, cx, cz, st & 1)] === STEP_BRIDGE;
    for (let nd = 0; nd < 4; nd += 1)
      if ((nd ^ 2) !== (st & 3) && (!onBr || nd === (st & 3))) tryDir(s, cur, cx, cz, nd);
  }
  return -1;
};
const routeOnce = (
  ws: RouterWorkspace,
  pathId: string,
  start: Cell2,
  goal: Cell2,
  width: number,
  allowBridge: boolean,
  ends?: RouteEnds,
): { ok: true; cells: WalkCell[] } | { ok: false; error: FrontageError } => {
  if (!inGrid(ws.grid, start.x, start.z) || !inGrid(ws.grid, goal.x, goal.z))
    return fail('invalid_input', 'bounds', { pathId });
  const cache = getStepCache(ws, width);
  const seg: Seg = {
    ws,
    cache,
    allowBridge,
    width,
    start,
    goal,
    goalIdx: gridIndex(ws.grid, goal.x, goal.z),
    goalY: ends?.goalY,
    banned: ownCells(ws, width, start, ends),
  };
  for (let attempt = 0; attempt <= SELF_RETRIES; attempt += 1) {
    const goalSt = search(seg, ends?.startY);
    if (goalSt < 0) break;
    const cells = rebuild(seg, goalSt, ends?.startY);
    if (!cells) return fail('slope', 'path_slope', { pathId });
    const back = doublingBack(seg, cells);
    if (back.length === 0) return { ok: true, cells };
    for (const i of back) seg.banned.add(i);
  }
  return fail('slope', 'no_legal_route', { pathId });
};
/** Routes land-first; tries straight water bridges only if blocked or land > factor * bridge. */
export const routeSegment = (
  ws: RouterWorkspace,
  pathId: string,
  start: Cell2,
  goal: Cell2,
  width: number,
  ends?: RouteEnds,
): { ok: true; cells: WalkCell[] } | { ok: false; error: FrontageError } => {
  const land = routeOnce(ws, pathId, start, goal, width, false, ends);
  const manhattan = Math.abs(start.x - goal.x) + Math.abs(start.z - goal.z);
  if (land.ok && land.cells.length - 1 <= BRIDGE_DETOUR_FACTOR * manhattan) return land;
  const br = routeOnce(ws, pathId, start, goal, width, true, ends);
  if (!land.ok) return br;
  return br.ok && land.cells.length - 1 > BRIDGE_DETOUR_FACTOR * (br.cells.length - 1) ? br : land;
};
/** Farthest cell a straight street can reach from `s` without running beside another one. */
export const rayReachLand = (
  ws: RouterWorkspace,
  s: WalkCell,
  dir: Cardinal,
  w: number,
  maxS: number,
): Cell2 => {
  const cache = getStepCache(ws, w);
  const axis = dir.dx !== 0 ? 0 : 1;
  let rLo = s.y;
  let rHi = s.y;
  let best: Cell2 = s;
  for (let k = 1; k <= maxS; k += 1) {
    const x = s.x + dir.dx * k;
    const z = s.z + dir.dz * k;
    if (!inGrid(ws.grid, x, z)) break;
    const slot = ensureStep(ws, cache, x, z, axis);
    if (cache.state[slot] !== STEP_OK) break;
    const i = gridIndex(ws.grid, x, z);
    const joining = k < w && (ws.marks[i]! & CENTRE) !== 0;
    if (!joining && (cache.crowded[i]! & (1 << axis)) !== 0) break;
    rLo = Math.max(cache.lo[slot]!, rLo - 1);
    rHi = Math.min(cache.hi[slot]!, rHi + 1);
    if (rLo > rHi) break;
    best = { x, z };
  }
  return best;
};
