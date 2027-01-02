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
import { HEADINGS, cellAt, fail, gridIndex, inGrid, lieOf } from './grid';
import { coasting, doublingBack, ownCells, rebuildProfile, type RouteEnds } from './routeProfile';
import {
  CENTRE,
  DIAGONAL,
  MODES,
  STEP_BAD,
  STEP_BRIDGE,
  STEP_OK,
  STRIDE,
  TURN,
  cellOf,
  distance,
  ensureStep,
  getStepCache,
  headingAt,
  stateOf,
  tooNear,
  turnRun,
  type Approach,
  type RouterWorkspace,
  type StepCache,
} from './routerState';
import type { Cell2, FrontageError, StreetClass, WalkCell } from './types';

/** A route searched again after doubling back; each try blocks what doubled. */
const SELF_RETRIES = 4;
const BLOCK = 8; // cost units in one block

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
/** All four lines through this cell share the same detour bound and endpoint exceptions. */
const checkEntry = (s: Seg, i: number, x: number, z: number): void => {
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
  return bankBlocks(s, ni, nx, nz, nd) ? -1 : ns;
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
const searchWithin = (s: Seg, startY: number): number => {
  const { ws, cache, start } = s;
  ws.search.curStamp += 1;
  ws.search.heapSize = 0;
  const sIdx = gridIndex(ws.grid, start.x, start.z);
  checkEntry(s, sIdx, start.x, start.z);
  const h0 = ws.search.estimate[sIdx]!;
  const enough = turnRun(s.street.bend);
  for (let d = 0; d < 8; d += 1) {
    const slot = ensureStep(ws, cache, start.x, start.z, lieOf(d));
    if (cache.state[slot] !== STEP_OK) continue;
    const sLo = Math.max(cache.lo[slot]!, startY);
    const sHi = Math.min(cache.hi[slot]!, startY);
    if (sLo > sHi) continue;
    const st = stateOf(ws, sIdx, d, enough);
    ws.search.stamp[st] = ws.search.curStamp;
    ws.search.bestDist[st] = 0;
    ws.search.parent[st] = -1;
    push(ws, st, sLo, sHi, h0);
  }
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
    const { x, z } = cellAt(ws.grid, idx);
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
/** Widen the cost corridor from a few bends to a detour, then the full legal grid.
 * A pruned state cannot tie a goal inside the budget. Only a complete search can fail. */
const search = (s: Seg, startY: number): number => {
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
/** A route of one street class between two cells, or why there is none. */
export const routeSegment = (
  ws: RouterWorkspace,
  pathId: string,
  start: Cell2,
  goal: Cell2,
  street: StreetClass,
  ends: RouteEnds,
): { ok: true; cells: WalkCell[] } | { ok: false; error: FrontageError } => {
  const { widest: width } = street.profile;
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
    goalY: ends.goalY,
    longest: distance(start, goal) + (ends.detour ?? Infinity),
    budget: Infinity,
    clipped: false,
    banned: ownCells(ws, width, start, ends.behind),
  };
  let why = 'no_legal_route';
  for (let attempt = 0; attempt <= SELF_RETRIES; attempt += 1) {
    const goalSt = search(seg, ends.startY);
    if (goalSt < 0) break;
    const found = rebuildProfile(ws, cache, street, goalSt, ends);
    const cells = 'cells' in found ? found.cells : null;
    // What a route may not do is found on the whole of it; the next search keeps off those cells.
    const bad = cells
      ? [...doublingBack(ws, width, start, seg.goalIdx, cells), ...coasting(ws, street, cells)]
      : [];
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
