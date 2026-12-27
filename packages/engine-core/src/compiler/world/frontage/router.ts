/**
 * Bounded typed-array A* over one zone's cells. A street runs on eight headings and turns an
 * eighth at a time, after a run long enough to keep the radius of its class. A state is a cell, a
 * heading and how far the run has come. Cost, in eighths of a block: the length of a step, halved
 * on ground already public; half the class's turn cost for an eighth; the climb as the length the
 * steepest grade would need for it; the cut or fill under the step, which over water is the whole
 * height of the deck; and nearness to water within the wished distance. Water within the limit is
 * never taken, except straight on to a bridge. Bridges are straight, only over water cells. A step
 * along a run's line within the spacing of it is blocked, so routes cross and join streets but
 * never run beside them; a route that would double back beside itself is searched again with that
 * stretch blocked.
 */
import {
  CARDINALS,
  HEADINGS,
  crossCells,
  crossOffsets,
  fail,
  forEachCrossCell,
  forEachStreetCell,
  gridIndex,
  headingOf,
  inGrid,
  lieOf,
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
const CENTRE = 16; // beside the four run bits: 1 << lie
/** A step check for each lie of a run, and one for the square it turns on. */
const TURN = 4;
const MODES = 5;
/** A step along a diagonal, in blocks. */
const DIAGONAL = Math.SQRT2;

export interface RouteEnds {
  readonly startY?: number;
  readonly goalY?: number;
  /** The heights climbed through to reach the start, and past the goal, on the streets joined. */
  readonly lead?: readonly number[];
  readonly tail?: readonly number[];
  /** How much further than straight a way to the goal may go; no limit when none is said. */
  readonly detour?: number;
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
  /** A bit per lie along which a step here comes closer than the spacing to a parallel street. */
  readonly crowded: Uint8Array;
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
interface Seg {
  readonly ws: RouterWorkspace;
  readonly cache: StepCache;
  readonly street: StreetClass;
  readonly width: number;
  readonly start: Cell2;
  readonly goal: Cell2;
  readonly goalIdx: number;
  readonly goalY?: number;
  /** Most that the ways to a cell from both ends may come to, straight. */
  readonly longest: number;
  readonly banned: Set<number>;
  field?: Approach;
  budget: number;
  clipped: boolean;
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
/** Cardinal steps from every cell to the nearest marked one; far beyond the grid without any. */
export const distanceFrom = (grid: UsableGrid, marked: Uint8Array): Int32Array => {
  const out = new Int32Array(grid.sizeX * grid.sizeZ).fill(BRIDGE_LIMIT);
  const { sizeX } = grid;
  for (let i = 0; i < out.length; i += 1) {
    if (marked[i]) out[i] = 0;
    else {
      if (i >= sizeX) out[i] = Math.min(out[i]!, out[i - sizeX]! + 1);
      if (i % sizeX) out[i] = Math.min(out[i]!, out[i - 1]! + 1);
    }
  }
  for (let i = out.length - 1; i >= 0; i -= 1) {
    if (i + sizeX < out.length) out[i] = Math.min(out[i]!, out[i + sizeX]! + 1);
    if ((i + 1) % sizeX) out[i] = Math.min(out[i]!, out[i + 1]! + 1);
  }
  return out;
};
/** Cells of a run before it may turn an eighth: an eighth of a circle of radius `bend`. */
const turnRun = (bend: number): number => Math.max(1, Math.ceil((bend * Math.PI) / 4));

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
  shore: distanceFrom(grid, grid.water),
  lowest: new Int32Array(grid.water.length).map((_, i) => {
    const { x, z } = cellAt(grid, i);
    const deck = grid.water[i] !== 0 ? grid.waterLevelTicks[i]! + 1 : -BRIDGE_LIMIT;
    return Math.max(deck, waterBeside(grid, x, z));
  }),
});

export const createRouterWorkspace = (
  grid: UsableGrid,
  maxCutFill: number,
  spacing: number,
  bend: number,
  terrain: ReturnType<typeof routeTerrain>,
): RouterWorkspace => {
  const total = grid.sizeX * grid.sizeZ;
  const runs = turnRun(bend);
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
    runs,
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
const getStepCache = (ws: RouterWorkspace, width: number): StepCache => {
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
/** Move a complete heap entry without constructing a tuple or a typed array view. */
const hCopy = (d: Int32Array, to: number, from: number): void => {
  d[to] = d[from]!;
  d[to + 1] = d[from + 1]!;
  d[to + 2] = d[from + 2]!;
  d[to + 3] = d[from + 3]!;
  d[to + 4] = d[from + 4]!;
};
const push = ({ search }: RouterWorkspace, st: number, lo: number, hi: number, h: number): void => {
  if ((search.heapSize + 1) * STRIDE > search.heapData.length) {
    const next = new Int32Array(search.heapData.length * 2);
    next.set(search.heapData);
    search.heapData = next;
  }
  const d = search.heapData;
  const g = search.bestDist[st]!;
  const f = (g + h) | 0;
  let i = search.heapSize++;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    const at = parent * STRIDE;
    if ((f - d[at]! || st - d[at + 2]!) >= 0) break;
    hCopy(d, i * STRIDE, at);
    i = parent;
  }
  const at = i * STRIDE;
  d[at] = f;
  d[at + 1] = g;
  d[at + 2] = st;
  d[at + 3] = lo;
  d[at + 4] = hi;
};
/** Drop the first entry, always comparing by estimated cost and then state. */
const hPop = ({ search }: RouterWorkspace): void => {
  const last = --search.heapSize * STRIDE;
  if (!last) return;
  const d = search.heapData;
  const f = d[last]!;
  const st = d[last + 2]!;
  let i = 0;
  for (let l = STRIDE; l < last; l = 2 * i + STRIDE) {
    const r = l + STRIDE;
    const m = r < last && (d[r]! - d[l]! || d[r + 2]! - d[l + 2]!) < 0 ? r : l;
    if ((f - d[m]! || st - d[m + 2]!) < 0) break;
    hCopy(d, i, m);
    i = m;
  }
  hCopy(d, i, last);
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
  let decked = false;
  forEachStreetCell(line, lo, hi, (x, z, at) => {
    const i = gridIndex(grid, x, z);
    if (pubState[i] !== 0) return;
    decked ||= grid.water[i] !== 0;
    publish(ws, x, z, 1, at.y);
  });
  if (decked)
    ws.decks = distanceFrom(
      grid,
      grid.water.map((wet, i) => (pubState[i] ? wet : 0)),
    );
  for (const c of line) marks[gridIndex(grid, c.x, c.z)]! |= CENTRE;
  ws.approach = undefined;
  markRuns(ws, line, width);
  return true;
};
export const stampPlaza = (ws: RouterWorkspace, bounds: Bounds2, y: number): void => {
  ws.approach = undefined;
  for (let z = bounds.minZ; z <= bounds.maxZ; z += 1) {
    for (let x = bounds.minX; x <= bounds.maxX; x += 1) publish(ws, x, z, 2, y);
  }
};
/** All four lines through this cell share the same detour bound and endpoint exceptions. */
const checkEntry = (s: Seg, i: number, x: number, z: number) => {
  const { ws } = s;
  const cell = { x, z };
  ws.search.checked[i] = ws.search.curStamp;
  ws.search.banks[i] = 0;
  if (s.field) {
    ws.search.estimate[i] = leastCost(s, cell, i);
    const bound = ws.search.settled[i] === s.field.stamp ? ws.search.costToGoal[i]! : s.field.floor;
    ws.search.remaining[i] = Math.max(remainingCost(s, cell, i), bound);
    if (bound === Infinity || distance(s.start, cell) + distance(cell, s.goal) > s.longest) {
      ws.search.barred[i] = 15;
      return;
    }
  }
  if (s.banned.has(i)) {
    ws.search.barred[i] = 15;
    return;
  }
  const near = (p: Cell2) => Math.max(Math.abs(x - p.x), Math.abs(z - p.z)) < s.width;
  const shared = (ws.marks[i]! & CENTRE) !== 0 && (near(s.start) || near(s.goal));
  ws.search.barred[i] = shared ? 0 : s.cache.crowded[i]!;
};

/** Both directions of a line see the same bank and the same water along the crossing. */
const bankBlocks = (s: Seg, i: number, x: number, z: number, nd: number): boolean => {
  const { ws } = s;
  const lie = lieOf(nd);
  const bit = 1 << lie;
  if (ws.search.banks[i]! & bit) return (ws.search.banks[i]! & (bit << 4)) !== 0;
  ws.search.banks[i]! |= bit;
  if (
    ws.pubState[i] !== 0 ||
    !tooNear(ws.grid, ws.shore, s.street, { x, z }, lie) ||
    bridging(s, x, z, nd)
  )
    return false;
  ws.search.banks[i]! |= bit << 4;
  return true;
};
/** Cells of the later of two stretches of one route that run side by side. */
const doublingBack = (s: Seg, cells: readonly WalkCell[]): number[] => {
  const runs = straightRuns(cells, s.width);
  for (let j = 1; j < runs.length; j += 1) {
    const b = runs[j]!;
    // Parallels a diagonal apart are closer than their difference says.
    const unit = b.lie % 2 === 0 ? 1 : DIAGONAL;
    const beside = runs.slice(0, j).some((a) => {
      const apart = Math.abs(a.lat - b.lat) / unit - s.width;
      return (
        a.lie === b.lie && apart < s.ws.spacing && Math.min(a.to, b.to) > Math.max(a.from, b.from)
      );
    });
    if (!beside) continue;
    const ends = [s.goalIdx, gridIndex(s.ws.grid, s.start.x, s.start.z)];
    return cells
      .slice(b.first, b.last + 1)
      .map((c) => gridIndex(s.ws.grid, c.x, c.z))
      .filter((i) => !ends.includes(i));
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
  const slot = gridIndex(ws.grid, cx, cz) * MODES + mode;
  if (c.state[slot] !== STEP_UNSET) return slot;
  const acc: Acc = {
    lo: -BRIDGE_LIMIT,
    hi: BRIDGE_LIMIT,
    bridge: false,
    bed: BRIDGE_LIMIT,
    n: 0,
  };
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
/** A state is `cell * 8 * runs + heading * runs + run - 1`. */
const cellOf = (ws: RouterWorkspace, st: number): number => Math.floor(st / (8 * ws.runs));
const headingAt = (ws: RouterWorkspace, st: number): number => Math.floor(st / ws.runs) % 8;
const stateOf = (ws: RouterWorkspace, cell: number, heading: number, run: number): number =>
  (cell * 8 + heading) * ws.runs + run - 1;
/** Blocks from `a` to `b` over eight headings. */
const distance = (a: Cell2, b: Cell2): number => {
  const [dx, dz] = [Math.abs(a.x - b.x), Math.abs(a.z - b.z)];
  return Math.max(dx, dz) + (DIAGONAL - 1) * Math.min(dx, dz);
};
/** Water straight on or straight back within the limit: the step belongs to a crossing. */
const bridging = (s: Seg, x: number, z: number, heading: number): boolean => {
  const { dx, dz } = HEADINGS[heading]!;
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
 * Cells of a route that come near water without crossing it: the clearance is given up only on
 * the straight way onto a bridge and off it.
 */
const coasting = (s: Seg, cells: readonly WalkCell[]): number[] => {
  const { grid, pubState, shore } = s.ws;
  const tight = cells.map((c, i) => {
    const heading = i > 0 ? headingOf(cells[i - 1]!, c) : headingOf(c, cells[i + 1] ?? c);
    const own = pubState[gridIndex(grid, c.x, c.z)] === 0;
    return own && tooNear(grid, shore, s.street, c, lieOf(Math.max(0, heading)));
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
/**
 * What one step of `length` blocks costs, in eighths of a block of street; `eighths` is the turn
 * before it and `bed` is given for a step on a deck.
 */
const stepCost = (
  s: Seg,
  ni: number,
  length: number,
  deck: number,
  rise: number,
  eighths: number,
  bed: number | undefined,
): number => {
  const { ws, street } = s;
  const turning = (eighths * BLOCK * street.turnCost) / 2;
  // A tick is half a block: its climb costs 0.5 / grade blocks, its earth half a block.
  const climbing = (rise * BLOCK) / (2 * street.grade);
  const step = (cost: number) => Math.round(cost * length + turning + climbing);
  if (ws.pubState[ni] !== 0) return step(BLOCK / 2);
  // A deck is a block of building over the way itself, and its piers reach the bed.
  if (bed !== undefined) return step(2 * BLOCK + (Math.max(0, deck - bed) * BLOCK) / 2);
  const earth = (Math.abs(deck - ws.grid.heightTicks[ni]!) * BLOCK) / 2;
  // Near water the class seeks its wished distance, from either side of it.
  const d = ws.shore[ni]!;
  const off = d <= 2 * street.shoreWish ? Math.abs(d - street.shoreWish) : 0;
  const coast = (BLOCK * off) / (street.shoreWish + 1);
  return step(BLOCK + earth + coast);
};
/**
 * Whether the class may step onto the deck cell `from`: it is already on the deck behind, or a
 * deck starts here and goes straight on, no longer than the span and no closer than that to a
 * deck already laid.
 */
const crossable = (s: Seg, from: Cell2, heading: number): boolean => {
  const { ws, cache, street } = s;
  const { dx, dz } = HEADINGS[heading]!;
  const step = heading % 2 === 0 ? 1 : DIAGONAL;
  const deck = (x: number, z: number) =>
    cache.state[ensureStep(ws, cache, x, z, lieOf(heading))] === STEP_BRIDGE;
  let { x, z } = from;
  if (deck(x - dx, z - dz)) return true;
  for (let length = step; inGrid(ws.grid, x, z); length += step, x += dx, z += dz) {
    if (!deck(x, z)) return true;
    const i = gridIndex(ws.grid, x, z);
    const beside = ws.grid.water[i] !== 0 && ws.pubState[i] === 0 && ws.decks[i]! <= street.span;
    if (length > street.span || beside) return false;
  }
  return false;
};
const allowedStep = (
  s: Seg,
  ni: number,
  nx: number,
  nz: number,
  nd: number,
  turn: boolean,
  st: number,
): number => {
  const { ws, cache } = s;
  const lie = lieOf(nd);
  if (ws.search.checked[ni] !== ws.search.curStamp) checkEntry(s, ni, nx, nz);
  const bit = 1 << lie;
  if (ws.search.barred[ni]! & bit || (turn && ws.search.barred[cellOf(ws, st)]! & bit)) return -1;
  const ns = ensureStep(ws, cache, nx, nz, lie);
  const br = cache.state[ns] === STEP_BRIDGE;
  if (
    br
      ? ni === s.goalIdx || turn || !crossable(s, { x: nx, z: nz }, nd)
      : cache.state[ns] !== STEP_OK
  )
    return -1;
  if (bankBlocks(s, ni, nx, nz, nd)) return -1;
  return ns;
};

const tryDir = (
  s: Seg,
  st: number,
  g: number,
  rLo: number,
  rHi: number,
  cx: number,
  cz: number,
  nd: number,
  run: number,
  turn: boolean,
): void => {
  const { ws, cache } = s;
  const { dx, dz } = HEADINGS[nd]!;
  // Between the first step of a turn and the last forced step there is one
  // predecessor and one successor. Keep both ends on the heap for equal-cost
  // joins, but carry the height interval through the middle without queuing it.
  const enough = turnRun(s.street.bend);
  for (; ; run += 1) {
    const nx = cx + dx;
    const nz = cz + dz;
    if (!inGrid(ws.grid, nx, nz)) return;
    const ni = gridIndex(ws.grid, nx, nz);
    const ns = allowedStep(s, ni, nx, nz, nd, turn, st);
    if (ns < 0) return;
    const br = cache.state[ns] === STEP_BRIDGE;
    let nLo = Math.max(cache.lo[ns]!, rLo - 1);
    let nHi = Math.min(cache.hi[ns]!, rHi + 1);
    if (ni === s.goalIdx && s.goalY !== undefined) {
      nLo = Math.max(nLo, s.goalY);
      nHi = Math.min(nHi, s.goalY);
    }
    if (nLo > nHi) return;
    const rise = Math.max(0, cache.lo[ns]! - rHi, rLo - cache.hi[ns]!);
    const deck = Math.min(nHi, Math.max(nLo, cache.target[ns]!));
    const length = nd % 2 === 0 ? 1 : DIAGONAL;
    const bed = br ? cache.bed[ns]! : undefined;
    const ng = g + stepCost(s, ni, length, deck, rise, turn ? 1 : 0, bed);
    const next = stateOf(ws, ni, nd, run);
    if (ws.search.stamp[next] === ws.search.curStamp && ng >= ws.search.bestDist[next]!) return;
    if (ng + ws.search.remaining[ni]! > s.budget) {
      s.clipped = true;
      return;
    }
    ws.search.stamp[next] = ws.search.curStamp;
    ws.search.bestDist[next] = ng;
    ws.search.parent[next] = st;
    if (turn || run >= enough - 1 || ni === s.goalIdx)
      return push(ws, next, nLo, nHi, ws.search.estimate[ni]!);
    st = next;
    g = ng;
    cx = nx;
    cz = nz;
    rLo = nLo;
    rHi = nHi;
  }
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
/** The first step by which a climb has run longer than a flight, or -1. */
export const overlong = (ticks: readonly number[], flight: number, landing: number): number => {
  let first = -1;
  let level = 0;
  for (let i = 1; i < ticks.length; i += 1) {
    if (ticks[i] === ticks[i - 1]) {
      level += 1;
      if (level >= landing) first = -1;
      continue;
    }
    level = 0;
    if (first < 0) first = i;
    if (i - first >= flight) return i;
  }
  return -1;
};
/**
 * Heights in flights: where a climb would run longer than the class's flight, a level landing
 * comes first, also where the climb of a joined street counts on. Of the landing lengths the class
 * allows, the one that keeps the street nearest its ground, the longer one on a tie.
 */
const inFlights = (
  los: readonly number[],
  his: readonly number[],
  tgt: readonly number[],
  { flight, landing: [short, long] }: StreetClass,
  { lead = [], tail = [] }: RouteEnds,
): number[] | null => {
  const past = (ticks: readonly number[]) => overlong([...lead, ...ticks, ...tail], flight, short);
  let best: number[] | null = null;
  let least = Infinity;
  for (let length = long; length >= short; length -= 1) {
    const rise: number[] = [];
    let ticks = relaxBoundedTicks(los, his, tgt, rise);
    let at = ticks ? past(ticks) : -1;
    if (ticks && at < 0) return ticks;
    while (ticks && at >= 0) {
      // The landing lies on this stretch, also when the limit passes at or beyond one of its ends.
      const from = Math.max(1, Math.min(at - lead.length, ticks.length - length));
      let added = false;
      for (let i = from; i < from + length; i += 1) {
        added ||= rise[i] !== 0;
        rise[i] = 0;
      }
      ticks = added ? relaxBoundedTicks(los, his, tgt, rise) : null;
      at = ticks ? past(ticks) : -1;
    }
    const off = ticks?.reduce((sum, tick, i) => sum + Math.abs(tick - tgt[i]!), 0) ?? Infinity;
    if (off < least) [best, least] = [ticks, off];
  }
  return best;
};
/** The heights of a found route; where no ticks fit, the cells it turns on. */
const rebuild = (
  s: Seg,
  goalSt: number,
  ends: RouteEnds,
): { cells: WalkCell[] } | { turns: number[] } => {
  const { ws, cache } = s;
  const rev: number[] = [];
  for (let st = goalSt; st >= 0; st = ws.search.parent[st]!) rev.push(st);
  rev.reverse();
  const los: number[] = [];
  const his: number[] = [];
  const tgt: number[] = [];
  const pts: Cell2[] = [];
  for (let i = 0; i < rev.length; i += 1) {
    const dir = headingAt(ws, rev[i]!);
    const { x, z } = cellAt(ws.grid, cellOf(ws, rev[i]!));
    const turns = i > 0 && i + 1 < rev.length && dir !== headingAt(ws, rev[i + 1]!);
    const mode = turns ? TURN : lieOf(dir);
    const slot = ensureStep(ws, cache, x, z, mode);
    let lo = cache.lo[slot]!;
    let hi = cache.hi[slot]!;
    const fixed = i === 0 ? ends.startY : i === rev.length - 1 ? s.goalY : undefined;
    if (fixed !== undefined) {
      lo = Math.max(lo, fixed);
      hi = Math.min(hi, fixed);
    }
    los.push(lo);
    his.push(hi);
    tgt.push(cache.target[slot]!);
    pts.push({ x, z });
  }
  const headings = rev.map((st) => headingAt(ws, st));
  // An eighth turns the inner edge by less than the half width, so that much level is enough.
  const rad = Math.max(Math.abs(cache.loOff), cache.hiOff);
  const laid = clampCornerBand(headings, los, his, tgt, rad);
  const ticks = laid ? inFlights(los, his, tgt, s.street, ends) : null;
  if (ticks) return { cells: pts.map((p, i) => ({ x: p.x, z: p.z, y: ticks[i]! })) };
  const turned = pts.filter((_, i) => i > 0 && headings[i] !== headings[i + 1]);
  return { turns: turned.slice(0, -1).map((p) => gridIndex(ws.grid, p.x, p.z)) };
};
/** Brings `offStreet` up to the ground made public since the last search. */
const settle = ({ grid, offStreet, opened }: RouterWorkspace): void => {
  for (const i of opened) offStreet[i] = 0;
  for (let head = 0; head < opened.length; head += 1) {
    const i = opened[head]!;
    const x = i % grid.sizeX;
    const left = x === 0 ? 0 : -1;
    const right = x + 1 === grid.sizeX ? 0 : 1;
    const next = offStreet[i]! + 1;
    const last = Math.min(i + grid.sizeX, offStreet.length - 1);
    for (let row = i < grid.sizeX ? i : i - grid.sizeX; row <= last; row += grid.sizeX) {
      for (let n = row + left; n <= row + right; n += 1) {
        if (offStreet[n]! <= next) continue;
        offStreet[n] = next;
        opened.push(n);
      }
    }
  }
  opened.length = 0;
};
/**
 * The least a way from `from` to the goal can cost: half a block a block on streets, and near a
 * whole one for the blocks it has to go before it reaches one. A step costs at least 7.5 eighths a
 * block off a street and 4 on it.
 */
const leastCost = (s: Seg, from: Cell2, i: number): number => {
  const far = distance(from, s.goal);
  const off = Math.min(far, Math.max(0, s.ws.offStreet[i]! - 1));
  return Math.floor(far * (BLOCK / 2) + off * (BLOCK / 2 - 0.5));
};
/**
 * Either every remaining step is off street (8 straight, 11 diagonal), or a route pays
 * at least the public price (4 and 6) plus four for each step before reaching public
 * ground and after leaving it. Keep the heap estimate unchanged to preserve ties.
 */
const remainingCost = (s: Seg, from: Cell2, i: number): number => {
  const dx = Math.abs(from.x - s.goal.x);
  const dz = Math.abs(from.z - s.goal.z);
  const major = Math.max(dx, dz);
  const minor = Math.min(dx, dz);
  const off = Math.max(0, s.ws.offStreet[i]! - 1) + s.ws.offStreet[s.goalIdx]!;
  return Math.min(8 * major + 3 * minor, 4 * (major + off) + 2 * minor);
};

/** One reverse field per workspace. A new stamp or a rollback discards it.
 * The reverse search ignores the detour ellipse. Reuse only when the
 * new start cannot open a previously barred entry in the settled field. */
interface Approach {
  readonly goal: number;
  readonly height: number | undefined;
  readonly street: StreetClass;
  readonly start: Cell2;
  readonly stamp: number;
  floor: number;
}

const compatible = (s: Seg, field: Approach): boolean => {
  if (s.goalIdx !== field.goal || s.street !== field.street || s.goalY !== field.height)
    return false;
  if (s.start === field.start) return true;
  const { start, width, ws } = s;
  for (let z = start.z - width + 1; z < start.z + width; z += 1) {
    for (let x = start.x - width + 1; x < start.x + width; x += 1) {
      if (!inGrid(ws.grid, x, z)) continue;
      const i = gridIndex(ws.grid, x, z);
      if (ws.marks[i]! & CENTRE && ws.search.settled[i] === field.stamp) return false;
    }
  }
  return true;
};

/** Keep the incoming heading but allow turns without a minimum run.
 * Adjacent cross sections need only admit some pair one tick apart.
 * Price entry into the forward destination, using its cheapest possible deck
 * and the minimum rise between the two intervals. */
const predecessors = (s: Seg, state: number, cost: number): void => {
  const { ws, cache, goalIdx, goalY } = s;
  const i = Math.floor(state / 8);
  const d = state % 8;
  const { x, z } = cellAt(ws.grid, i);
  const { dx, dz } = HEADINGS[d]!;
  if (!inGrid(ws.grid, x - dx, z - dz)) return;
  const at = allowedStep(s, i, x, z, d, false, state);
  if (at < 0) return;
  const lo = cache.lo[at]!;
  const hi = cache.hi[at]!;
  if (i === goalIdx && goalY !== undefined && (lo > goalY || hi < goalY)) return;
  const prev = gridIndex(ws.grid, x - dx, z - dz);
  const bridge = cache.state[at] === STEP_BRIDGE;
  const deck = bridge ? lo : Math.max(lo, Math.min(hi, ws.grid.heightTicks[i]!));
  const approach = (heading: number) => {
    const from = ensureStep(ws, cache, x - dx, z - dz, lieOf(heading));
    if (cache.state[from] === STEP_BAD) return;
    const rise = Math.max(0, lo - cache.hi[from]!, cache.lo[from]! - hi);
    if (rise > 1) return;
    const length = d % 2 === 0 ? 1 : DIAGONAL;
    const bed = bridge ? cache.bed[at]! : undefined;
    const g = cost + stepCost(s, i, length, deck, rise, heading === d ? 0 : 1, bed);
    const st = prev * 8 + heading;
    const { search } = ws;
    if (search.stamp[st] === search.curStamp && g >= search.bestDist[st]!) return;
    search.stamp[st] = search.curStamp;
    search.bestDist[st] = g;
    push(ws, st, 0, 0, 0);
  };
  if (!bridge && cache.state[ensureStep(ws, cache, x - dx, z - dz, TURN)] === STEP_OK) {
    approach((d + 1) % 8);
    approach((d + 7) % 8);
  }
  approach(d);
};

/** Dijkstra settles the cheapest arrival over all headings first. Unsettled
 * cells cost at least the frontier minimum, infinity only on exhaustion.
 * Reuse the forward heap and stamps before the first widening pass. */
const approaches = (s: Seg, origin: number): Approach => {
  const { ws, street, goalIdx: goal, goalY: height } = s;
  const { search, approach } = ws;
  if (!s.banned.size && approach && compatible(s, approach)) return approach;
  search.curStamp += 1;
  const field: Approach = {
    start: s.start,
    goal,
    height,
    street,
    stamp: search.curStamp,
    floor: Infinity,
  };
  ws.approach = s.banned.size ? undefined : field;
  const span = Math.max(Math.abs(s.start.x - s.goal.x), Math.abs(s.start.z - s.goal.z));
  // Two headings per cell of the endpoint square, plus the eight neighbours
  // in every heading. This caps preprocessing only, never the legal search.
  const limit = Math.min(ws.marks.length * 2, 2 * span * span + 64);
  search.heapSize = 0;
  for (let d = 0; d < 8; d += 1) {
    const st = goal * 8 + d;
    search.stamp[st] = search.curStamp;
    search.bestDist[st] = 0;
    push(ws, st, 0, 0, 0);
  }
  for (let count = 0; search.heapSize; count += 1) {
    const cost = search.heapData[1]!;
    const state = search.heapData[2]!;
    const i = Math.floor(state / 8);
    if (i === origin || count === limit) {
      field.floor = cost;
      break;
    }
    hPop(ws);
    if (cost !== search.bestDist[state]) continue;
    if (search.settled[i] !== field.stamp) {
      search.settled[i] = field.stamp;
      search.costToGoal[i] = cost;
    }
    predecessors(s, state, cost);
  }
  return field;
};

/** Widen the cost corridor from a few bends to a detour, then the full legal grid.
 * A pruned state cannot tie a goal inside the budget. Only a complete search can fail. */
const search = (s: Seg, startY?: number): number => {
  const { ws, start, street } = s;
  ws.spent.routes += 1;
  settle(ws);
  const origin = gridIndex(ws.grid, start.x, start.z);
  s.field = undefined;
  s.field = approaches(s, origin);
  if (ws.search.settled[origin] !== s.field.stamp && s.field.floor === Infinity) return -1;
  const lower = remainingCost(s, start, origin);
  const turns = BLOCK * (street.turnCost + 2);
  for (const extra of [turns, 4 * turns + Math.ceil(lower / 8), Infinity]) {
    s.budget = lower + extra;
    s.clipped = false;
    const goal = searchWithin(s, startY);
    if (goal >= 0 || !s.clipped) return goal;
  }
  return -1;
};
const searchWithin = (s: Seg, startY?: number): number => {
  const { ws, cache, start } = s;
  ws.search.curStamp += 1;
  ws.search.heapSize = 0;
  const sIdx = gridIndex(ws.grid, start.x, start.z);
  checkEntry(s, sIdx, start.x, start.z);
  const h0 = ws.search.estimate[sIdx]!;
  for (let d = 0; d < 8; d += 1) {
    const slot = ensureStep(ws, cache, start.x, start.z, lieOf(d));
    if (cache.state[slot] !== STEP_OK) continue;
    const sLo = startY !== undefined ? Math.max(cache.lo[slot]!, startY) : cache.lo[slot]!;
    const sHi = startY !== undefined ? Math.min(cache.hi[slot]!, startY) : cache.hi[slot]!;
    if (sLo > sHi) continue;
    const st = stateOf(ws, sIdx, d, turnRun(s.street.bend));
    ws.search.stamp[st] = ws.search.curStamp;
    ws.search.bestDist[st] = 0;
    ws.search.parent[st] = -1;
    push(ws, st, sLo, sHi, h0);
  }
  const enough = turnRun(s.street.bend);
  while (ws.search.heapSize > 0) {
    const d = ws.search.heapData;
    const g = d[1]!;
    const st = d[2]!;
    const lo = d[3]!;
    const hi = d[4]!;
    hPop(ws);
    if (g !== ws.search.bestDist[st]) continue;
    ws.spent.expansions += 1;
    const idx = cellOf(ws, st);
    if (idx === s.goalIdx) return st;
    const x = ws.grid.minX + (idx % ws.grid.sizeX);
    const z = ws.grid.minZ + Math.floor(idx / ws.grid.sizeX);
    const heading = headingAt(ws, st);
    const run = (st % ws.runs) + 1;
    // Every queued state has already had its cross section checked.
    tryDir(s, st, g, lo, hi, x, z, heading, Math.min(run + 1, enough), false);
    if (run < enough || cache.state[idx * MODES + lieOf(heading)] === STEP_BRIDGE) continue;
    const cs = ensureStep(ws, cache, x, z, TURN);
    if (cache.state[cs] !== STEP_OK || cache.hi[cs]! < lo || cache.lo[cs]! > hi) continue;
    tryDir(s, st, g, lo, hi, x, z, (heading + 1) % 8, 1, true);
    tryDir(s, st, g, lo, hi, x, z, (heading + 7) % 8, 1, true);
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
    longest: distance(start, goal) + (ends?.detour ?? Infinity),
    budget: Infinity,
    clipped: false,
    banned: ownCells(ws, width, start, ends),
  };
  let why = 'no_legal_route';
  for (let attempt = 0; attempt <= SELF_RETRIES; attempt += 1) {
    const goalSt = search(seg, ends?.startY);
    if (goalSt < 0) break;
    const found = rebuild(seg, goalSt, ends ?? {});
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
