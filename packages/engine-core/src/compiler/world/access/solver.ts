/**
 * Deterministic A* solver connecting exterior ports to nearest legal public walk cells (#3718).
 * One BatchIndex + L1 distance transform per batch, one packed Int32Array node arena with
 * an Int32Array min-heap, and a plain numeric total order: (cut, distance, risers, bends, key).
 * The cut is the half blocks by which the walk leaves the ground, so a walk lies in the ground;
 * a cell of an earlier walk is ground by then.
 * Shapes are derived once on the finalized union (see index.ts for the canonical rule).
 */

import * as O from './obstacles';
import {
  CARDINAL_DIRS,
  assertInt,
  compareBlocker,
  compareText,
  dirIndexOf,
  makeAccessId,
  resolveSearchRadius,
  transformExteriorPort,
  type AccessBatchResult,
  type AccessBlocker,
  type AccessFailureReason,
  type AccessOptions,
  type AccessRequest,
  type AccessResult,
  type AccessTerrain,
  type AccessVolume,
  type PublicWalkCell,
  type TransformedPort,
  type VoxelBox,
  type WalkCell,
  type WalkStep,
  type WalkStepRole,
} from './types';

const DEFAULT_SUPPORT_TICKS = 6;
const DEFAULT_MAX_EXPANSIONS = 250_000;
const MAX_BLOCKERS = 16;
const Y_BIAS = 1024;
const Y_STRIDE = 2048;
const S = 9; // [col, y, dir, dist, risers, bends, f, parent, cut]

type Node = readonly [number, number, number, number, number, number, number, number, number];

interface Arena {
  count: number;
  cap: number;
  d: Int32Array;
  keys: Float64Array;
  heap: Int32Array;
  heapSize: number;
  best: Map<number, number>;
  alt: Map<number, number>;
}

interface Ctx {
  readonly index: O.BatchIndex;
  readonly arena: Arena;
  readonly seed: number;
  readonly radius: number;
  readonly maxExpansions: number;
}

interface PortRun {
  readonly ctx: Ctx;
  readonly reserved: Map<number, O.ReservationEntry>;
  readonly port: TransformedPort;
  readonly thresholdCols: ReadonlySet<number>;
  readonly stoopCols: ReadonlySet<number>;
  readonly blockers: Map<number, AccessBlocker>;
  bestGoal: { id: number; targetId: string } | null;
}

const createArena = (cap = 1024): Arena => ({
  count: 0,
  cap,
  d: new Int32Array(cap * S),
  keys: new Float64Array(cap),
  heap: new Int32Array(cap),
  heapSize: 0,
  best: new Map(),
  alt: new Map(),
});

const cmpNode = (a: Arena, i: number, j: number): number => {
  const d = a.d;
  const bi = i * S;
  const bj = j * S;
  return (
    d[bi + 8] - d[bj + 8] ||
    d[bi + 6] - d[bj + 6] ||
    d[bi + 3] - d[bj + 3] ||
    d[bi + 4] - d[bj + 4] ||
    d[bi + 5] - d[bj + 5] ||
    a.keys[i] - a.keys[j]
  );
};

const swap = (h: Int32Array, i: number, j: number): void => {
  const t = h[i];
  h[i] = h[j];
  h[j] = t;
};

const hasCol = (a: Arena, start: number, col: number): boolean => {
  for (let id = start; id !== -1; id = a.d[id * S + 7]) {
    if (a.d[id * S] === col) return true;
  }
  return false;
};

const sameCols = (a: Arena, idA: number, colB: number, parentB: number): boolean => {
  let lenA = 0;
  for (let id = idA; id !== -1; id = a.d[id * S + 7]) {
    const col = a.d[id * S];
    if (col !== colB && !hasCol(a, parentB, col)) return false;
    lenA += 1;
  }
  let lenB = 1;
  for (let id = parentB; id !== -1; id = a.d[id * S + 7]) lenB += 1;
  return lenA === lenB;
};

const cmpCost = (a: Arena, id: number, vals: Node): number => {
  const b = id * S;
  return (
    vals[8] - a.d[b + 8] || vals[3] - a.d[b + 3] || vals[4] - a.d[b + 4] || vals[5] - a.d[b + 5]
  );
};

/** Whether nothing of this cut and at least this length can improve on a goal already found. */
const beyond = (a: Arena, goal: number, cut: number, distance: number): boolean =>
  (cut - a.d[goal * S + 8] || distance - a.d[goal * S + 3]) > 0;

const pushNode = (a: Arena, key: number, vals: Node): void => {
  const prev = a.best.get(key);
  let targetMap = a.best;
  let demote = -1;
  if (prev !== undefined) {
    if (cmpCost(a, prev, vals) < 0) {
      demote = prev;
    } else {
      const alt = a.alt.get(key);
      if (alt !== undefined && cmpCost(a, alt, vals) >= 0) return;
      if (sameCols(a, prev, vals[0], vals[7])) return;
      targetMap = a.alt;
    }
  }
  if (a.count >= a.cap) {
    a.cap *= 2;
    const d = new Int32Array(a.cap * S);
    const keys = new Float64Array(a.cap);
    const heap = new Int32Array(a.cap);
    d.set(a.d);
    keys.set(a.keys);
    heap.set(a.heap);
    a.d = d;
    a.keys = keys;
    a.heap = heap;
  }
  const id = a.count++;
  const b = id * S;
  for (let k = 0; k < S; k += 1) a.d[b + k] = vals[k];
  a.keys[id] = key;
  if (demote !== -1 && !sameCols(a, demote, vals[0], vals[7])) a.alt.set(key, demote);
  targetMap.set(key, id);
  let i = a.heapSize++;
  a.heap[i] = id;
  while (i > 0 && cmpNode(a, a.heap[i], a.heap[(i - 1) >> 1]) < 0) {
    const p = (i - 1) >> 1;
    swap(a.heap, i, p);
    i = p;
  }
};

const heapPop = (a: Arena): number => {
  const h = a.heap;
  const top = h[0];
  const n = --a.heapSize;
  if (n === 0) return top;
  h[0] = h[n];
  for (let i = 0; ;) {
    const l = (i << 1) + 1;
    const r = l + 1;
    let s = l < n && cmpNode(a, h[l], h[i]) < 0 ? l : i;
    if (r < n && cmpNode(a, h[r], h[s]) < 0) s = r;
    if (s === i) return top;
    swap(h, i, s);
    i = s;
  }
};

const packKey = (ci: number, originY: number, y: number, dir: number): number => {
  const ly = y - originY + Y_BIAS;
  if (ly < 0 || ly >= Y_STRIDE) throw new Error(`Walk elevation out of range: ${y - originY}`);
  return (ci * Y_STRIDE + ly) * 4 + dir;
};

const streetRank = (b: AccessBlocker): number => (b.reason === 'street-blocked' ? 0 : 1);

const fail = (
  port: TransformedPort,
  reason: AccessFailureReason,
  blockers: readonly AccessBlocker[] = [],
): AccessResult => ({
  ok: false,
  portId: port.portId,
  sourceId: port.sourceId,
  threshold: port.threshold,
  outward: port.outward,
  reason,
  blockers: blockers.slice(0, MAX_BLOCKERS),
});

const cbox = (x: number, z: number, y: number, h: number): VoxelBox => ({
  minX: x,
  maxX: x,
  minZ: z,
  maxZ: z,
  minY: y,
  maxY: y + h,
});

const swingBox = (p: TransformedPort): VoxelBox | null => {
  if (p.swingDepth <= 0) return null;
  const t = p.threshold;
  const x0 = t.x + p.outward.dx;
  const z0 = t.z + p.outward.dz;
  const x1 = t.x + p.swingDepth * p.outward.dx + (p.width - 1) * p.right.dx;
  const z1 = t.z + p.swingDepth * p.outward.dz + (p.width - 1) * p.right.dz;
  return {
    minX: Math.min(x0, x1),
    maxX: Math.max(x0, x1),
    minZ: Math.min(z0, z1),
    maxZ: Math.max(z0, z1),
    minY: t.y,
    maxY: t.y + p.headroomTicks,
  };
};

const inspectDoorway = (
  index: O.BatchIndex,
  reserved: ReadonlyMap<number, O.ReservationEntry>,
  port: TransformedPort,
) => {
  const t = port.threshold;
  const thresholdCols = new Set<number>();
  const stoop: WalkCell[] = [];
  const stoopCols = new Set<number>();
  const blockers: AccessBlocker[] = [];
  for (let lat = 0; lat < port.width; lat += 1) {
    const tx = t.x + lat * port.right.dx;
    const tz = t.z + lat * port.right.dz;
    if (O.inBounds(index.bounds, tx, tz)) thresholdCols.add(O.colIndex(index, tx, tz));
    const head = O.checkStanding(index, tx, tz, t.y, port.headroomTicks);
    if (head) blockers.push(head);
  }
  for (let fwd = 1; fwd <= port.stoopDepth; fwd += 1) {
    for (let lat = 0; lat < port.width; lat += 1) {
      const s: WalkCell = {
        x: t.x + fwd * port.outward.dx + lat * port.right.dx,
        z: t.z + fwd * port.outward.dz + lat * port.right.dz,
        y: t.y,
      };
      stoop.push(s);
      const b = O.checkWalkCell(index, s.x, s.z, s.y, port.headroomTicks, false);
      if (!O.inBounds(index.bounds, s.x, s.z)) {
        blockers.push(b ?? { ...s, reason: 'bounds-blocked' });
        continue;
      }
      const ci = O.colIndex(index, s.x, s.z);
      stoopCols.add(ci);
      if (b) {
        const reason =
          fwd <= port.swingDepth && b.reason === 'headroom-blocked' ? 'swing-blocked' : b.reason;
        blockers.push({ ...b, reason });
        continue;
      }
      const ex = reserved.get(ci);
      if (ex && ex.y !== s.y) {
        blockers.push({ ...s, reason: 'reservation-conflict', sourceId: ex.portIds[0] });
      }
    }
  }
  blockers.sort(compareBlocker);
  return { thresholdCols, stoop, stoopCols, swingVolume: swingBox(port), blockers };
};

const isBetterGoal = (
  a: Arena,
  id: number,
  tid: string,
  best: { id: number; targetId: string },
) => {
  const [bi, bj] = [id * S, best.id * S];
  return (
    (a.d[bi + 8] - a.d[bj + 8] ||
      a.d[bi + 3] - a.d[bj + 3] ||
      a.d[bi + 4] - a.d[bj + 4] ||
      a.d[bi + 5] - a.d[bj + 5] ||
      compareText(tid, best.targetId) ||
      a.keys[id] - a.keys[best.id]) < 0
  );
};

const checkGoal = (run: PortRun, cur: number, cCol: number, cY: number): boolean => {
  const here = run.ctx.index.publicTargets.get(cCol);
  if (!here) return false;
  let matched = false;
  for (const t of here) {
    if (t.y !== cY) continue;
    matched = true;
    if (!run.bestGoal || isBetterGoal(run.ctx.arena, cur, t.targetId, run.bestGoal)) {
      run.bestGoal = { id: cur, targetId: t.targetId };
    }
  }
  return matched;
};

const hasColumnAtOtherY = (a: Arena, cur: number, col: number, y: number): boolean => {
  for (let id = cur; id !== -1; id = a.d[id * S + 7]) {
    const b = id * S;
    if (a.d[b] === col && a.d[b + 1] !== y) return true;
  }
  return false;
};

const tryNeighbor = (run: PortRun, cur: number, cCol: number, dirIdx: number, dy: number): void => {
  const { index, arena: a } = run.ctx;
  const bc = cur * S;
  const dir = CARDINAL_DIRS[dirIdx];
  const nx = O.colX(index, cCol) + dir.dx;
  const nz = O.colZ(index, cCol) + dir.dz;
  const nCol = O.colIndex(index, nx, nz);
  const ny = a.d[bc + 1] + dy;
  if (run.stoopCols.has(nCol) && ny !== run.port.threshold.y) return;
  if (hasColumnAtOtherY(a, cur, nCol, ny)) return;
  const blocker = O.checkWalkCell(
    index,
    nx,
    nz,
    ny,
    run.port.headroomTicks,
    O.hasPublicAt(index, nCol, ny),
  );
  if (blocker) {
    // The street is checked last, so it names a column better than a reason at another height.
    if (!run.blockers.has(nCol) || blocker.reason === 'street-blocked') {
      run.blockers.set(nCol, blocker);
    }
    return;
  }
  const nextRes = run.reserved.get(nCol);
  if (nextRes && nextRes.y !== ny) {
    if (!run.blockers.has(nCol)) {
      run.blockers.set(nCol, {
        x: nx,
        z: nz,
        y: ny,
        reason: 'reservation-conflict',
        sourceId: nextRes.portIds[0],
      });
    }
    return;
  }
  const dist = a.d[bc + 3] + 1;
  const bends = a.d[bc + 5] + (dirIdx === a.d[bc + 2] ? 0 : 1);
  pushNode(a, packKey(nCol, run.port.threshold.y, ny, dirIdx), [
    nCol,
    ny,
    dirIdx,
    dist,
    a.d[bc + 4] + Math.abs(dy),
    bends,
    dist + index.targetDist[nCol],
    cur,
    a.d[bc + 8] + (nextRes ? 0 : Math.abs(ny - index.terrain.sample(nx, nz)!.groundY)),
  ]);
};

const expandNode = (run: PortRun, cur: number, cCol: number): void => {
  const { index, arena: a, radius } = run.ctx;
  const cx = O.colX(index, cCol);
  const cz = O.colZ(index, cCol);
  const dist = a.d[cur * S + 3] + 1;
  for (let dirIdx = 0; dirIdx < 4; dirIdx += 1) {
    const dir = CARDINAL_DIRS[dirIdx];
    const nx = cx + dir.dx;
    const nz = cz + dir.dz;
    if (
      Math.abs(nx - run.port.threshold.x) > radius ||
      Math.abs(nz - run.port.threshold.z) > radius ||
      !O.inBounds(index.bounds, nx, nz)
    ) {
      continue;
    }
    const nCol = O.colIndex(index, nx, nz);
    if (run.thresholdCols.has(nCol)) continue;
    const least = dist + index.targetDist[nCol];
    if (run.bestGoal && beyond(a, run.bestGoal.id, a.d[cur * S + 8], least)) continue;
    for (let dy = -1; dy <= 1; dy += 1) tryNeighbor(run, cur, cCol, dirIdx, dy);
  }
};

const commitSolution = (
  ctx: Ctx,
  reserved: Map<number, O.ReservationEntry>,
  port: TransformedPort,
  env: ReturnType<typeof inspectDoorway>,
  goal: { id: number; targetId: string },
): AccessResult => {
  const { index, arena: a } = ctx;
  const cells: WalkCell[] = [];
  for (let id = goal.id; id !== -1; id = a.d[id * S + 7]) {
    const col = a.d[id * S];
    cells.push({ x: O.colX(index, col), z: O.colZ(index, col), y: a.d[id * S + 1] });
  }
  cells.reverse();
  const full = [
    { x: cells[0].x - port.outward.dx, z: cells[0].z - port.outward.dz, y: port.threshold.y },
    ...cells,
  ];
  const used = new Set<number>();
  const clearance: VoxelBox[] = [];
  const walk: WalkStep[] = full.map((cell, i) => {
    const base = index.terrain.sample(cell.x, cell.z)?.groundY ?? cell.y;
    const ci = O.colIndex(index, cell.x, cell.z);
    const role: WalkStepRole =
      i === 0
        ? 'threshold'
        : i === full.length - 1
          ? 'target'
          : env.stoopCols.has(ci)
            ? 'stoop'
            : 'path';
    const supportFromY = role === 'threshold' ? Math.min(cell.y, base) : base;
    used.add(ci);
    O.commitReservation(reserved, ci, port.portId, {
      ...cell,
      supportFromY,
      headroomTicks: port.headroomTicks,
      level: role !== 'path' || O.hasPublicAt(index, ci, cell.y),
    });
    clearance.push(cbox(cell.x, cell.z, cell.y, port.headroomTicks));
    return {
      ...cell,
      kind: 'block',
      facing: null,
      supportFromY,
      supportToY: cell.y,
      headroomTicks: port.headroomTicks,
      role,
    };
  });
  for (const s of env.stoop) {
    const ci = O.colIndex(index, s.x, s.z);
    if (used.has(ci)) continue;
    O.commitReservation(reserved, ci, port.portId, {
      ...s,
      supportFromY: index.terrain.sample(s.x, s.z)?.groundY ?? s.y,
      headroomTicks: port.headroomTicks,
      level: true,
    });
    clearance.push(cbox(s.x, s.z, s.y, port.headroomTicks));
  }
  const bg = goal.id * S;
  return {
    ok: true,
    portId: port.portId,
    sourceId: port.sourceId,
    entryId: makeAccessId(ctx.seed, port.sourceId, port.portId, port.threshold),
    targetId: goal.targetId,
    threshold: port.threshold,
    outward: port.outward,
    stoop: env.stoop,
    swingVolume: env.swingVolume,
    walk,
    clearance,
    cost: { distance: a.d[bg + 3], risers: a.d[bg + 4], bends: a.d[bg + 5] },
  };
};

const solvePort = (
  ctx: Ctx,
  reserved: Map<number, O.ReservationEntry>,
  port: TransformedPort,
): AccessResult => {
  const { index, arena: a } = ctx;
  const env = inspectDoorway(index, reserved, port);
  if (env.blockers.length > 0) return fail(port, env.blockers[0].reason, env.blockers);
  if (index.publicTargets.size === 0) return fail(port, 'no-public-target');
  a.count = 0;
  a.heapSize = 0;
  a.best.clear();
  a.alt.clear();
  const outIdx = dirIndexOf(port.outward);
  for (let lat = 0; lat < port.width; lat += 1) {
    const s = env.stoop[lat];
    const ci = O.colIndex(index, s.x, s.z);
    if (index.targetDist[ci] < O.INF_DIST) {
      const ground = index.terrain.sample(s.x, s.z)?.groundY ?? s.y;
      const cut = reserved.has(ci) ? 0 : Math.abs(s.y - ground);
      const node: Node = [ci, s.y, outIdx, 0, 0, 0, index.targetDist[ci], -1, cut];
      pushNode(a, packKey(ci, port.threshold.y, s.y, outIdx), node);
    }
  }
  const run: PortRun = {
    ctx,
    reserved,
    port,
    thresholdCols: env.thresholdCols,
    stoopCols: env.stoopCols,
    blockers: new Map(),
    bestGoal: null,
  };
  let expansions = 0;
  let exhausted = false;
  while (a.heapSize > 0) {
    const cur = heapPop(a);
    const key = a.keys[cur];
    if (a.best.get(key) !== cur && a.alt.get(key) !== cur) continue;
    const bc = cur * S;
    if (run.bestGoal && beyond(a, run.bestGoal.id, a.d[bc + 8], a.d[bc + 6])) break;
    if (checkGoal(run, cur, a.d[bc], a.d[bc + 1])) continue;
    if (expansions++ >= ctx.maxExpansions) {
      exhausted = true;
      break;
    }
    expandNode(run, cur, a.d[bc]);
  }
  if (!run.bestGoal) {
    // A column the walk entered at some height is no obstacle; a shared walk still counts.
    const entered = new Set(Array.from({ length: a.count }, (_, id) => a.d[id * S]));
    const real = [...run.blockers].filter(
      ([col, b]) => !entered.has(col) || b.reason === 'reservation-conflict',
    );
    return fail(
      port,
      exhausted ? 'budget-exhausted' : 'unreachable',
      real.map(([, b]) => b).sort((x, y) => streetRank(x) - streetRank(y) || compareBlocker(x, y)),
    );
  }
  return commitSolution(ctx, reserved, port, env, run.bestGoal);
};

const lowerBound = (index: O.BatchIndex, port: TransformedPort): number => {
  let best = O.INF_DIST;
  for (let lat = 0; lat < port.width; lat += 1) {
    const x = port.threshold.x + port.outward.dx + lat * port.right.dx;
    const z = port.threshold.z + port.outward.dz + lat * port.right.dz;
    if (O.inBounds(index.bounds, x, z))
      best = Math.min(best, index.targetDist[O.colIndex(index, x, z)]);
  }
  return best;
};

const isResConflict = (res: AccessResult): boolean =>
  !res.ok &&
  (res.reason === 'reservation-conflict' ||
    (res.reason === 'unreachable' &&
      res.blockers.some((b) => b.reason === 'reservation-conflict')));

const solvePass = (ctx: Ctx, order: readonly TransformedPort[]) => {
  const reserved = new Map<number, O.ReservationEntry>();
  const raw = order.map((p) => solvePort(ctx, reserved, p));
  return { raw, reserved, failures: raw.filter((r) => !r.ok).length };
};

/**
 * Connects exterior ports using one shared BatchIndex, ordering by shortest L1 lower bound
 * (ties by portId, sourceId). Retries once with the first reservation-only failure moved
 * to the front, keeping the retry only when total failures decrease. Shapes are computed
 * once at the end over the finalized union.
 */
export const resolveAccessBatch = (
  terrain: AccessTerrain,
  publicCells: readonly PublicWalkCell[],
  volumes: readonly AccessVolume[],
  requests: readonly AccessRequest[],
  options: AccessOptions,
): AccessBatchResult => {
  const seed = assertInt(options.seed, 'options.seed');
  const radius = resolveSearchRadius(options);
  const maxSupportTicks = Math.max(
    0,
    assertInt(options.maxSupportTicks ?? DEFAULT_SUPPORT_TICKS, 'maxSupportTicks'),
  );
  const maxExpansions = Math.max(
    1,
    assertInt(options.maxExpansions ?? DEFAULT_MAX_EXPANSIONS, 'maxExpansions'),
  );
  const ports = requests.map((req) => transformExteriorPort(req.placement, req.port));
  const index = O.buildBatchIndex(terrain, ports, radius, volumes, publicCells, maxSupportTicks);
  const ordered = ports
    .map((port) => ({ port, lb: lowerBound(index, port) }))
    .sort(
      (a, b) =>
        a.lb - b.lb ||
        compareText(a.port.portId, b.port.portId) ||
        compareText(a.port.sourceId, b.port.sourceId),
    )
    .map((e) => e.port);
  const ctx: Ctx = { index, arena: createArena(), seed, radius, maxExpansions };
  let pass = solvePass(ctx, ordered);
  const ci = pass.raw.findIndex(isResConflict);
  if (ci > 0) {
    const retry = solvePass(ctx, [ordered[ci], ...ordered.filter((_, i) => i !== ci)]);
    if (retry.failures < pass.failures) pass = retry;
  }
  const { shapes, reservedWalk } = O.finalizeUnion(index, pass.reserved);
  const results = pass.raw
    .map((r): AccessResult => {
      if (!r.ok) return r;
      const walk = r.walk.map((s) => ({ ...s, ...shapes.get(O.colIndex(index, s.x, s.z))! }));
      return { ...r, walk };
    })
    .sort((a, b) => compareText(a.portId, b.portId) || compareText(a.sourceId, b.sourceId));
  return {
    results,
    reservedWalk,
    reservedClearance: reservedWalk.map((e) => cbox(e.x, e.z, e.y, e.headroomTicks)),
  };
};
