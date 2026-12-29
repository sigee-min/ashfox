import type { NavigationChange } from '../../../adapters/v185';
import type {
  NavigationRoute,
  NavigationStatus,
  NavigationWindow,
} from '../../spec/gameplay/navigation';
import type { CapsuleConfig } from '../../spec/gameplay/control';
import type { SpatialPoint } from '../../../adapters/v185';
import type { SpatialWorld } from '../../../adapters/v185';
import { WalkTerrain, type WalkSpan } from './terrain';
export * from './steering';

interface WalkNode {
  span: WalkSpan;
  cost: number;
  rank: number;
  parent?: WalkNode;
}
function walkBefore(a: WalkNode, b: WalkNode) {
  return a.rank < b.rank || (a.rank === b.rank && a.span.key < b.span.key);
}
class WalkSearch {
  readonly touched = new Set<number>();
  readonly seen = new Map<WalkSpan, WalkNode>();
  readonly closed = new Set<WalkSpan>();
  readonly heap: WalkNode[] = [];
  best?: WalkNode;
  target?: WalkSpan;
  missing = false;
  done = false;
  constructor(
    readonly goal: SpatialPoint,
    readonly start?: SpatialPoint,
  ) {}
  push(node: WalkNode) {
    this.seen.set(node.span, node);
    const h = this.heap;
    let i = h.length;
    while (i > 0) {
      const j = (i - 1) >> 1;
      if (!walkBefore(node, h[j]!)) break;
      h[i] = h[j]!;
      i = j;
    }
    h[i] = node;
  }
  pop() {
    const h = this.heap,
      last = h.pop()!;
    if (!h.length) return;
    let i = 0;
    while (i * 2 + 1 < h.length) {
      let j = i * 2 + 1;
      if (j + 1 < h.length && walkBefore(h[j + 1]!, h[j]!)) j++;
      if (!walkBefore(h[j]!, last)) break;
      h[i] = h[j]!;
      i = j;
    }
    h[i] = last;
  }
}

function walkRoute(status: NavigationStatus, node?: WalkNode, reverse = false): NavigationRoute {
  const spans: WalkSpan[] = [];
  for (let n = node; n; n = n.parent) spans.push(n.span);
  if (!reverse) spans.reverse();
  return {
    get status() {
      for (let i = 0; i < spans.length; i++) if (!spans[i]!.live) return 'stale';
      return status;
    },
    points: spans.map((s) => s.point),
    cost: node?.cost ?? 0,
  };
}

/** Fixed-step planner. Each work unit settles at most one span with four adjacent
 * columns. A reverse field is one handle shared by all its subscribers. */
export class Navigation {
  private readonly terrain: WalkTerrain;
  private readonly jobs = new Map<number, WalkSearch>();
  private readonly queue: number[] = [];
  private serial = 0;
  private epoch?: number;
  constructor(grid: NavigationWindow, config: CapsuleConfig) {
    this.terrain = new WalkTerrain(grid, config);
  }
  request(goal: SpatialPoint, start?: SpatialPoint) {
    const key = ++this.serial;
    this.jobs.set(key, new WalkSearch(goal, start));
    this.queue.push(key);
    return key;
  }
  cancel(key: number) {
    return this.jobs.delete(key);
  }
  private distance(s: WalkSearch, span: WalkSpan) {
    if (!s.start) return 0;
    const width = this.terrain.grid.width,
      a = Math.floor(span.key / 16),
      b = this.terrain.locate(s.goal);
    return (
      Math.abs((a % width) - (b % width)) + Math.abs(Math.floor(a / width) - Math.floor(b / width))
    );
  }
  private read(
    world: Pick<SpatialWorld, 'epoch' | 'query' | 'mediumAt'>,
    s: WalkSearch,
    cell: number,
  ) {
    s.touched.add(cell);
    const r = this.terrain.read(world, cell);
    if (r === 'unknown') s.missing = true;
    return r === 'ready' || r === 'unknown';
  }
  private seed(world: Pick<SpatialWorld, 'epoch' | 'query' | 'mediumAt'>, s: WalkSearch) {
    const a = s.start ?? s.goal,
      b = this.terrain.locate(s.goal),
      c = this.terrain.locate(a);
    if (b < 0 || c < 0) {
      s.done = true;
      return;
    }
    if (!this.read(world, s, c) || !this.read(world, s, b)) return;
    const first = this.terrain.nearest(c, a[1]);
    s.target = this.terrain.nearest(b, s.goal[1]);
    if (!first) {
      s.done = true;
      return;
    }
    s.push({ span: first, cost: 0, rank: this.distance(s, first) });
  }
  private visit(
    world: Pick<SpatialWorld, 'epoch' | 'query' | 'mediumAt'>,
    s: WalkSearch,
    n: WalkNode,
    cell: number,
  ) {
    if (cell < 0) return true;
    if (!this.read(world, s, cell)) return false;
    for (const other of this.terrain.columns.get(cell) ?? []) {
      const cost = n.cost + 1;
      if ((s.seen.get(other)?.cost ?? Infinity) <= cost) continue;
      const ok = s.start
        ? this.terrain.link(world, n.span, other)
        : this.terrain.link(world, other, n.span);
      if (ok === true)
        s.push({
          span: other,
          cost,
          rank: cost + this.distance(s, other),
          parent: n,
        });
      else if (ok === 'unknown') s.missing = true;
      else if (ok !== false) return false;
    }
    return true;
  }
  private expand(world: Pick<SpatialWorld, 'epoch' | 'query' | 'mediumAt'>, s: WalkSearch) {
    if (!s.heap.length) {
      this.seed(world, s);
      return;
    }
    const n = s.heap[0]!;
    s.pop();
    if (s.seen.get(n.span) === n) {
      const c = Math.floor(n.span.key / 16),
        w = this.terrain.grid.width,
        x = c % w,
        z = Math.floor(c / w);
      if (s.start && n.span === s.target) {
        s.done = true;
        s.best = n;
        return;
      }
      for (const cell of [
        this.terrain.cell(x, z - 1),
        this.terrain.cell(x - 1, z),
        this.terrain.cell(x + 1, z),
        this.terrain.cell(x, z + 1),
      ]) {
        if (!this.visit(world, s, n, cell)) {
          s.push(n);
          return;
        }
      }
      s.closed.add(n.span);
      if (!s.best || this.distance(s, n.span) < this.distance(s, s.best.span)) s.best = n;
    }
    s.done = !s.heap.length;
  }
  advance(
    world: Pick<SpatialWorld, 'epoch' | 'query' | 'mediumAt'>,
    budget: number,
    changes?: readonly NavigationChange[],
  ) {
    if (!Number.isSafeInteger(budget) || budget < 0)
      throw new RangeError('Invalid traversal budget');
    if (this.epoch !== undefined && this.epoch !== world.epoch && changes?.length !== 0) {
      const affected = this.terrain.invalidate(changes);
      for (const [key, s] of this.jobs)
        for (const cell of s.touched)
          if (affected(cell)) {
            this.cancel(key);
            break;
          }
    }
    this.epoch = world.epoch;
    let work = 0;
    while (work < budget && this.queue.length) {
      const key = this.queue.shift()!;
      const s = this.jobs.get(key);
      if (s) {
        this.expand(world, s);
        if (!s.done) this.queue.push(key);
      }
      work++;
    }
    return work;
  }
  route(key: number, from?: SpatialPoint): NavigationRoute {
    const s = this.jobs.get(key);
    if (!s) return walkRoute('stale');
    if (!s.start && from) {
      const span = this.terrain.nearest(this.terrain.locate(from), from[1]);
      if (span && s.closed.has(span)) return walkRoute('path', s.seen.get(span), true);
    }
    if (s.done && s.start && s.best) {
      if (s.best.span === s.target) return walkRoute('path', s.best);
      if (s.best.cost) return walkRoute('partial', s.best);
    }
    return walkRoute(s.done && !s.missing ? 'unreachable' : 'pending');
  }
}
