/**
 * Router workspace state: terrain caches, step feasibility cache, street/plaza stamping, shore
 * clearance checks, and public-ground breadth-first distance queries.
 */
import { groundLine } from '../support';
import {
  CARDINALS,
  cellAt,
  crossCells,
  crossOffsets,
  distanceFrom,
  forEachCrossCell,
  gridIndex,
  inGrid,
  lowerMedianBuf,
  straightRuns,
  waterBeside,
} from './grid';
import { forEachStreetCell, type Way } from './crossSection';
import type { Bounds2, Cell2, StreetClass, UsableGrid, WalkCell } from './types';

const BRIDGE_LIMIT = 1_000_000;
const STEP_UNSET = 0;
export const STRIDE = 5; // f, g, state, rLo, rHi
export const STEP_OK = 1;
export const STEP_BRIDGE = 2;
export const STEP_BAD = 3;
export const CENTRE = 16; // beside the four run bits: 1 << lie
/** A step check for each lie of a run, and one for the square it turns on. */
export const TURN = 4;
export const MODES = 5;
/** A step along a diagonal, in blocks. */
export const DIAGONAL = Math.SQRT2;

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
  /** A bit per lie along which a step here comes closer than the spacing to a parallel street. */
  readonly crowded: Uint8Array;
}
/** One reverse field per workspace. A new stamp or a rollback discards it.
 * The reverse search ignores the detour ellipse. Reuse only when the
 * new start cannot open a previously barred entry in the settled field. */
export interface Approach {
  readonly goal: number;
  readonly height: number | undefined;
  readonly street: StreetClass;
  readonly start: Cell2;
  readonly stamp: number;
  floor: number;
}
export interface RouterWorkspace {
  readonly grid: UsableGrid;
  readonly pubState: Uint8Array; // 0 free, 1 street, 2 plaza
  readonly pubHeight: Int32Array;
  /** Steps over eight headings from each cell to public ground, as of the last search. */
  readonly offStreet: Int32Array;
  /** Cells made public since. */
  readonly opened: number[];
  approach?: Approach;
  readonly marks: Uint8Array; // a bit per lie a street runs along here, and CENTRE
  readonly maxCutFill: number;
  /** Clear cells between two streets that run side by side. */
  readonly spacing: number;
  /** Cardinal steps from each cell to water, 0 on water. */
  readonly shore: Int32Array;
  /** Cardinal steps from each cell to the nearest deck laid. */
  decks: Int32Array;
  /** The ticks of ground not yet public: above water, none below a neighbour's, near streets. */
  readonly lowest: Int32Array;
  readonly highest: Int32Array;
  /** The longest run a search counts: the longest run before a turn of any class. */
  readonly runs: number;
  readonly search: ReturnType<typeof searchSpace>;
  readonly caches: Map<number, StepCache>;
  scratch: Int32Array;
  /** What the searches cost so far. */
  readonly spent: { routes: number; expansions: number };
}
interface Acc {
  lo: number;
  hi: number;
  bridge: boolean;
  /** The deepest bed among the water cells. */
  bed: number;
  n: number;
}

/** Cells of a run before it may turn an eighth: an eighth of a circle of radius `bend`. */
export const turnRun = (bend: number): number => Math.max(1, Math.ceil((bend * Math.PI) / 4));
/** A state is `cell * 8 * runs + heading * runs + run - 1`. */
export const cellOf = (ws: RouterWorkspace, st: number): number => Math.floor(st / (8 * ws.runs));
export const headingAt = (ws: RouterWorkspace, st: number): number => Math.floor(st / ws.runs) % 8;
export const stateOf = (ws: RouterWorkspace, cell: number, heading: number, run: number): number =>
  (cell * 8 + heading) * ws.runs + run - 1;
/** Blocks from `a` to `b` over eight headings. */
export const distance = (a: Cell2, b: Cell2): number => {
  const [dx, dz] = [Math.abs(a.x - b.x), Math.abs(a.z - b.z)];
  return Math.max(dx, dz) + (DIAGONAL - 1) * Math.min(dx, dz);
};
/** Plaza trials and network rebuilds use the same zone grid, one search at a time.
 * A new stamp isolates every search even when a different bend changes the state stride. */
const searchSpace = (grid: UsableGrid, bend: number) => {
  const total = grid.sizeX * grid.sizeZ;
  const count = total * 8 * turnRun(bend);
  return {
    steps: new Map<number, StepCache>(),
    stamp: new Uint32Array(count),
    checked: new Uint32Array(total),
    settled: new Uint32Array(total),
    costToGoal: new Int32Array(total),
    estimate: new Int32Array(total),
    remaining: new Int32Array(total),
    barred: new Uint8Array(total),
    banks: new Uint8Array(total),
    curStamp: 0,
    bestDist: new Int32Array(count),
    parent: new Int32Array(count),
    heapData: new Int32Array(Math.max(256, grid.sizeX * 4) * STRIDE),
    heapSize: 0,
  };
};
/** Plazas and reserved lots change usability, never the water or heights of this zone. */
export const routeTerrain = (grid: UsableGrid, bend: number) => ({
  search: searchSpace(grid, bend),
  shore: distanceFrom(grid, grid.water, BRIDGE_LIMIT),
  lowest: new Int32Array(grid.water.length).map((_, i) => {
    const { x, z } = cellAt(grid, i);
    const deck = grid.water[i] !== 0 ? groundLine(grid, i) + 1 : -BRIDGE_LIMIT;
    return Math.max(deck, waterBeside(grid, x, z));
  }),
});
export type RouteTerrain = ReturnType<typeof routeTerrain>;
export const createRouterWorkspace = (
  grid: UsableGrid,
  maxCutFill: number,
  spacing: number,
  bend: number,
  terrain: RouteTerrain,
): RouterWorkspace => {
  const total = grid.sizeX * grid.sizeZ;
  return {
    grid,
    pubState: new Uint8Array(total),
    pubHeight: new Int32Array(total),
    offStreet: new Int32Array(total).fill(BRIDGE_LIMIT),
    opened: [],
    marks: new Uint8Array(total),
    maxCutFill,
    spacing,
    shore: terrain.shore,
    decks: new Int32Array(total).fill(BRIDGE_LIMIT),
    lowest: terrain.lowest.slice(),
    highest: new Int32Array(total).fill(BRIDGE_LIMIT),
    runs: turnRun(bend),
    search: terrain.search,
    caches: new Map(),
    scratch: new Int32Array(25),
    spent: { routes: 0, expansions: 0 },
  };
};
/** Spreads the street mark of cell `i` over every cell whose cross-section comes too close. */
const widen = (ws: RouterWorkspace, c: StepCache, i: number, lie: number): void => {
  const { x, z } = cellAt(ws.grid, i);
  for (const side of crossCells(c.hiOff - c.loOff + 1 + 2 * ws.spacing, lie)) {
    const [cx, cz] = [x - side.x, z - side.z];
    if (inGrid(ws.grid, cx, cz)) c.crowded[gridIndex(ws.grid, cx, cz)]! |= 1 << lie;
  }
};
export const getStepCache = (ws: RouterWorkspace, width: number): StepCache => {
  const hit = ws.caches.get(width);
  if (hit) return hit;
  if (width * width > ws.scratch.length) ws.scratch = new Int32Array(width * width);
  // A new workspace supersedes the previous trial. Step heights are read only after
  // ensureStep has set the corresponding state for this trial.
  let c = ws.search.steps.get(width);
  if (c) {
    c.state.fill(STEP_UNSET);
    c.crowded.fill(0);
  } else {
    const { lo: loOff, hi: hiOff } = crossOffsets(width);
    const n = ws.marks.length * MODES;
    c = {
      loOff,
      hiOff,
      radius: width + 1,
      state: new Uint8Array(n),
      lo: new Int32Array(n),
      hi: new Int32Array(n),
      target: new Int32Array(n),
      bed: new Int32Array(n),
      crowded: new Uint8Array(ws.marks.length),
    };
    ws.search.steps.set(width, c);
  }
  ws.marks.forEach((mark, i) => {
    for (let lie = 0; lie < 4; lie += 1) if ((mark & (1 << lie)) !== 0) widen(ws, c, i, lie);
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
      c.state.fill(STEP_UNSET, (rz * sizeX + x0) * MODES, (rz * sizeX + x1 + 1) * MODES);
    }
  }
};
/** Makes (x, z) public ground at tick `y`: its neighbours stay within one tick of it. */
const publish = (ws: RouterWorkspace, x: number, z: number, state: 1 | 2, y: number): void => {
  const i = gridIndex(ws.grid, x, z);
  ws.pubState[i] = state;
  ws.pubHeight[i] = y;
  ws.opened.push(i);
  for (const { dx, dz } of CARDINALS) {
    if (!inGrid(ws.grid, x + dx, z + dz)) continue;
    const n = gridIndex(ws.grid, x + dx, z + dz);
    ws.lowest[n] = Math.max(ws.lowest[n]!, y - 1);
    ws.highest[n] = Math.min(ws.highest[n]!, y + 1);
  }
  invalidateStepCaches(ws, x, z);
};
/** Marks the ground along the straight runs of a street, so no other runs beside it. */
const markRuns = (ws: RouterWorkspace, line: readonly WalkCell[], width: number): void => {
  const { grid, pubState, marks } = ws;
  for (const r of straightRuns(line, width)) {
    for (const c of line.slice(r.first, r.last + 1)) {
      for (const side of crossCells(width, r.lie)) {
        if (!inGrid(grid, c.x + side.x, c.z + side.z)) continue;
        const i = gridIndex(grid, c.x + side.x, c.z + side.z);
        if (pubState[i] === 2 || (marks[i]! & (1 << r.lie)) !== 0) continue;
        marks[i]! |= 1 << r.lie;
        for (const cache of ws.caches.values()) widen(ws, cache, i, r.lie);
      }
    }
  }
};
/** Publishes a routed piece to later searches; false (and nothing stamped) on unusable ground. */
export const stampStreet = (ws: RouterWorkspace, way: Way): boolean => {
  const { grid, pubState, marks } = ws;
  const { line } = way;
  let usable = true;
  forEachStreetCell(way, 0, (x, z) => {
    if (!inGrid(grid, x, z)) usable = false;
    else {
      const i = gridIndex(grid, x, z);
      if (pubState[i] === 0 && grid.water[i] === 0 && grid.usable[i] !== 1) usable = false;
    }
  });
  if (!usable) return false;
  let decked = false;
  forEachStreetCell(way, 0, (x, z, at) => {
    const i = gridIndex(grid, x, z);
    if (pubState[i] !== 0) return;
    decked ||= grid.water[i] !== 0;
    publish(ws, x, z, 1, at.y);
  });
  if (decked)
    ws.decks = distanceFrom(
      grid,
      grid.water.map((wet, i) => (pubState[i] ? wet : 0)),
      BRIDGE_LIMIT,
    );
  for (const c of line) marks[gridIndex(grid, c.x, c.z)]! |= CENTRE;
  ws.approach = undefined;
  // Candidates keep clear of the widest cross-section.
  markRuns(ws, line, way.street.profile.widest);
  return true;
};
export const stampPlaza = (ws: RouterWorkspace, bounds: Bounds2, y: number): void => {
  ws.approach = undefined;
  for (let z = bounds.minZ; z <= bounds.maxZ; z += 1)
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) publish(ws, x, z, 2, y);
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
export const ensureStep = (
  ws: RouterWorkspace,
  c: StepCache,
  cx: number,
  cz: number,
  mode: number,
): number => {
  const slot = gridIndex(ws.grid, cx, cz) * MODES + mode;
  if (c.state[slot] !== STEP_UNSET) return slot;
  const acc: Acc = { lo: -BRIDGE_LIMIT, hi: BRIDGE_LIMIT, bridge: false, bed: BRIDGE_LIMIT, n: 0 };
  const ok =
    mode === TURN
      ? forEachCrossCell(cx, cz, 0, true, c.loOff, c.hiOff, (x, z) => evalCell(ws, x, z, acc))
      : crossCells(c.hiOff - c.loOff + 1, mode).every((side) =>
          evalCell(ws, cx + side.x, cz + side.z, acc),
        );
  if (!ok || (acc.bridge && mode === TURN)) {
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
export const canStep = (ws: RouterWorkspace, width: number, c: Cell2, lie: number): boolean => {
  const cache = getStepCache(ws, width);
  return cache.state[ensureStep(ws, cache, c.x, c.z, lie)] === STEP_OK;
};
/** Whether a dry cell of the travel way comes nearer to water than the class allows. */
export const tooNear = (
  grid: UsableGrid,
  shore: Int32Array,
  { profile: { widest: width }, shoreLimit }: StreetClass,
  { x, z }: Cell2,
  lie: number,
): boolean =>
  // No cell of the cross section lies further from the line than the width.
  shore[gridIndex(grid, x, z)]! <= shoreLimit + width + 1 &&
  crossCells(width, lie).some((side) => {
    const [cx, cz] = [x + side.x, z + side.z];
    if (!inGrid(grid, cx, cz)) return false;
    const i = gridIndex(grid, cx, cz);
    return grid.water[i] === 0 && shore[i]! <= shoreLimit;
  });
/**
 * Cardinal walking distance over stamped public ground (at most one tick per step).
 * Stops early once any index in `stopAt` is reached.
 */
export const publicWalkDistance = (
  ws: RouterWorkspace,
  starts: readonly Cell2[],
  stopAt?: ReadonlySet<number>,
): Int32Array => {
  const { grid, pubState, pubHeight } = ws;
  const out = new Int32Array(pubState.length).fill(-1);
  const queue: number[] = [];
  for (const c of starts) {
    const i = gridIndex(grid, c.x, c.z);
    if (out[i]! >= 0) continue;
    out[i] = 0;
    if (stopAt?.has(i)) return out;
    queue.push(i);
  }
  for (let head = 0; head < queue.length; head += 1) {
    const i = queue[head]!;
    const { x, z } = cellAt(grid, i);
    for (const { dx, dz } of CARDINALS) {
      if (!inGrid(grid, x + dx, z + dz)) continue;
      const n = gridIndex(grid, x + dx, z + dz);
      if (out[n]! >= 0 || pubState[n] === 0 || Math.abs(pubHeight[n]! - pubHeight[i]!) > 1)
        continue;
      out[n] = out[i]! + 1;
      if (stopAt?.has(n)) return out;
      queue.push(n);
    }
  }
  return out;
};
/** Whether any cell in `to` is reachable from `from` over stamped public ground. */
export const isPublicConnected = (
  ws: RouterWorkspace,
  from: readonly Cell2[],
  to: readonly Cell2[],
): boolean => {
  const goals = new Set(to.map((c) => gridIndex(ws.grid, c.x, c.z)));
  const dist = publicWalkDistance(ws, from, goals);
  for (const g of goals) if (dist[g]! >= 0) return true;
  return false;
};
