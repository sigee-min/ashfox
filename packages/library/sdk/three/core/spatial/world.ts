import { regionalChunkKey, type RegionalRevision } from '../../../spec/regionalIndex';
import {
  SpatialSweep,
  spatialRooms,
  type SpatialQuery,
  type SpatialInstance,
  type SpatialResult,
  type SpatialHit,
} from '../../../spec/spatial';
import { SpatialHull } from './hull';
import {
  indexInstances,
  combineTrees,
  SpatialClip,
  refit,
  intersects,
  type SpatialProxy,
  type SpatialTree,
} from './tree';

type Writable<T> = { -readonly [K in keyof T]: T[K] };
type ContactSlot = Writable<SpatialHit>;
type Leaf = {
  rooms: Map<string, SpatialInstance>;
  x: number;
  z: number;
  tree?: SpatialTree;
  doors: Map<string, SpatialTree>;
};
export interface SpatialBudget {
  /** Units cover filters, cells, BVH nodes and exact contact work. Aligned boxes
   * cost four units, other hulls the square of their expanded vertex count.
   * Frame allowance also covers each moving instance and transformed vertex.
   * A truncated answer with no hits exhausted work before completing the scan. */
  readonly call: number;
  readonly frame: number;
  readonly contacts: number;
}
const defaults: SpatialBudget = { call: 8192, frame: 4194304, contacts: 16 };
const stationaryVelocity = [0, 0, 0] as const;
const slot = (): ContactSlot => ({
  point: [0, 0, 0],
  normal: [0, 0, 0],
  velocity: stationaryVelocity,
  distance: 0,
  entity: '',
  id: '',
  layer: 'terrain',
  surface: 0,
  fraction: 0,
  startOverlap: false,
});

/** World coordinates stay absolute across renderer origin shifts. The returned result and
 * vectors are borrowed until the next query. Copy retained contacts. Only miss means free.
 * Call frame once per simulation step. A synchronous batch pins residency and pose state. */
export class SpatialWorld {
  private readonly clip: SpatialClip;
  private readonly rows = new Map<number, Map<number, Leaf>>();
  private readonly keys = new Map<string, Leaf>();
  private readonly dynamic = new Map<string, { tree?: SpatialTree; cost: number }>();
  private motionCost = 0;
  private changes = 0;
  /** Invalidate cached support after changing sampled poses or contact velocity. */
  invalidateMotion() {
    this.writable();
    this.changes++;
  }
  get epoch() {
    return this.changes;
  }
  private movers?: SpatialTree;
  protected available?: (sweep: SpatialSweep, stop: number) => number;
  private readonly sweep = new SpatialSweep();
  private readonly hull = new SpatialHull();
  private readonly pool: ContactSlot[];
  private readonly views: ContactSlot[][];
  private answer: Writable<SpatialResult>;
  private remaining = 0;
  private allowance = 0;
  private count = 0;
  private overflow = false;
  private locked = false;
  private reading = false;
  private disposed = false;
  private closing = false;
  readonly stats = { calls: 0, candidates: 0, work: 0, incomplete: 0 };
  readonly side: number;
  constructor(
    revision: RegionalRevision,
    readonly blockMeters: number,
    tileBlocks: number,
    private readonly budget: SpatialBudget = defaults,
  ) {
    this.budget = { ...budget };
    this.clip = new SpatialClip(blockMeters);
    this.side = tileBlocks * blockMeters;
    if (
      !Number.isFinite(this.side) ||
      this.side <= 0 ||
      ![budget.call, budget.frame, budget.contacts].every(
        (n) => Number.isSafeInteger(n) && n > 0,
      ) ||
      budget.contacts > 256
    )
      throw new RangeError('Invalid spatial budget');
    this.pool = Array.from({ length: budget.contacts }, slot);
    this.views = Array.from({ length: budget.contacts + 1 }, (_, i) => this.pool.slice(0, i));
    this.answer = { revision, status: 'unknown', hits: this.views[0]! };
    this.remaining = budget.frame;
  }
  get revision() {
    return this.answer.revision;
  }
  get resident() {
    return this.keys.size;
  }
  get active() {
    return this.dynamic.size;
  }

  writable() {
    if (this.locked || this.reading || this.disposed)
      throw new Error('Spatial world pinned or disposed');
  }

  frame() {
    this.writable();
    this.remaining = this.budget.frame - this.motionCost;
    this.stats.work = this.motionCost;
    this.stats.calls = this.stats.candidates = this.stats.incomplete = 0;
    this.refit();
  }

  /** Publish the resolved step without replenishing its query budget. */
  refit() {
    this.writable();
    if (this.movers) refit(this.movers);
  }

  /** The host samples poses and velocity from the same simulation step. Release tokens
   * belong to one registration, even if the next occupant reuses the same entity ID. */
  bind(instance: SpatialInstance) {
    this.writable();
    const { id, body } = instance;
    let cost = 1 + body.boxes.length * 8;
    for (const solid of body.solids) cost += solid.shape === 'box' ? 8 : solid.vertices.length;
    const total = this.motionCost - (this.dynamic.get(id)?.cost ?? 0) + cost;
    if (total > this.budget.frame) throw new RangeError('Spatial pose budget exceeded');
    const bound = { tree: indexInstances([instance], this.blockMeters), cost };
    this.dynamic.set(id, bound);
    this.motionCost = total;
    this.rebuild();
    return () => {
      if (this.dynamic.get(id) !== bound) return false;
      this.writable();
      this.dynamic.delete(id);
      this.motionCost -= cost;
      this.rebuild();
      return true;
    };
  }

  private rebuild() {
    this.changes++;
    const roots: SpatialTree[] = [];
    for (const { tree } of this.dynamic.values()) if (tree) roots.push(tree);
    this.movers = combineTrees(roots);
  }

  protected buildLeaf(x: number, z: number, instances: readonly SpatialInstance[]): Leaf {
    const d = this.side;
    const doors = new Map<string, SpatialTree>();
    const tree = indexInstances(
      instances,
      this.blockMeters,
      {
        min: [x * d, -Infinity, z * d],
        max: [(x + 1) * d, Infinity, (z + 1) * d],
      },
      this.clip,
      doors,
    );
    const rooms = new Map<string, SpatialInstance>();
    for (const e of instances) if (e.interior?.rooms.length) rooms.set(e.id, e);
    return { x, z, tree, doors, rooms };
  }

  acousticSpace(point: SpatialQuery['origin'], entity: string) {
    const leaf = this.rows
      .get(Math.floor(point[2] / this.side))
      ?.get(Math.floor(point[0] / this.side));
    const placement = leaf?.rooms.get(entity);
    return placement && spatialRooms(placement, point, this.blockMeters)[0]?.acousticSpace;
  }

  publish(x: number, z: number, instances: readonly SpatialInstance[]) {
    this.writable();
    this.installLeaf(this.buildLeaf(x, z, instances));
  }

  protected installLeaf(leaf: Leaf) {
    const { x, z } = leaf;
    let row = this.rows.get(z);
    if (!row) this.rows.set(z, (row = new Map()));
    this.changes++;
    row.set(x, leaf);
    this.keys.set(regionalChunkKey(this.revision.world, { level: 0, x, z }), leaf);
  }

  protected refitDoors(id: string, cells: Iterable<readonly [number, number]>) {
    this.invalidateMotion();
    for (const [x, z] of cells) {
      const parts = this.rows.get(z)?.get(x)?.doors.get(id);
      if (parts) refit(parts);
    }
  }

  evict(x: number, z: number) {
    this.writable();
    const row = this.rows.get(z);
    if (row?.delete(x)) this.changes++;
    if (!row?.size) this.rows.delete(z);
    this.keys.delete(regionalChunkKey(this.revision.world, { level: 0, x, z }));
  }

  advance(next: RegionalRevision) {
    this.writable();
    const old = this.revision;
    if (
      next.world !== old.world ||
      next.baseDigest !== old.baseDigest ||
      next.generation !== old.generation ||
      next.revision !== old.revision + 1
    )
      throw new Error('Stale spatial revision');
    this.changes++;
    this.answer = { revision: next, status: 'unknown', hits: this.views[0]! };
  }

  batch<T>(read: (world: SpatialWorld) => T) {
    this.writable();
    this.locked = true;
    try {
      return read(this);
    } finally {
      this.locked = false;
      if (this.closing) this.dispose();
    }
  }

  private charge(cost: number) {
    if (cost > this.allowance) return false;
    this.allowance -= cost;
    this.remaining -= cost;
    this.stats.work += cost;
    return true;
  }

  private record(p: SpatialProxy, limit: number) {
    const h = this.hull;
    let at = 0;
    for (; at < this.count; at++) {
      const other = this.pool[at]!;
      if (other.id === p.id) return;
      if (other.distance > h.distance || (other.distance === h.distance && other.id > p.id)) break;
    }
    if (this.count === limit) this.overflow = true;
    else this.count++;
    if (at === limit) return;
    const hit = this.pool[this.count - 1]!;
    for (let i = this.count - 1; i > at; i--) this.pool[i] = this.pool[i - 1]!;
    this.pool[at] = hit;
    hit.entity = p.entity.id;
    hit.id = p.id;
    hit.layer = p.layer;
    hit.frame = p.frame;
    hit.surface = p.surface;
    hit.distance = h.distance;
    hit.startOverlap = h.distance === 0;
    hit.fraction = this.sweep.travel ? h.distance / this.sweep.travel : 0;
    h.point.toArray(hit.point as [number, number, number]);
    h.normal.toArray(hit.normal as [number, number, number]);
    hit.velocity = p.entity.velocityAt?.(p.frame, hit.point) ?? stationaryVelocity;
  }

  private visit(node: SpatialTree, q: SpatialQuery, dynamic: boolean): boolean {
    if (!this.charge(1)) return false;
    if (!intersects(node, this.sweep.bounds)) return true;
    if ('left' in node)
      return this.visit(node.left, q, dynamic) && this.visit(node.right, q, dynamic);
    if (!dynamic && this.dynamic.has(node.entity.id)) return true;
    if (node.entity.id === q.exclude || (q.layers && !q.layers.includes(node.layer))) return true;
    const ground = q.path.kind === 'ground';
    if (ground && (node.layer === 'water' || node.layer === 'trigger')) return true;
    this.stats.candidates++;
    const size = (node.aligned ? 8 : node.points.length) * this.sweep.count;
    if (!this.charge(node.aligned && this.sweep.axial ? 4 : size * size)) return false;
    const h = this.hull;
    if (!h.cast(node.min, node.max, node.points, node.aligned, q.origin, this.sweep)) return false;
    if (h.distance !== Infinity && (!ground || h.normal.y > 0))
      this.record(node, Math.min(q.limit, this.pool.length));
    return true;
  }

  private visitCell({ tree, doors }: Leaf, q: SpatialQuery) {
    for (const part of doors.values()) if (!this.visit(part, q, false)) return false;
    return !tree || this.visit(tree, q, false);
  }

  private scan(q: SpatialQuery): SpatialResult['status'] {
    if (this.disposed) return 'unknown';
    this.allowance = Math.min(this.remaining, this.budget.call);
    if (!this.charge(1 + (q.layers?.length ?? 0))) return 'truncated';
    if (!this.sweep.prepare(q)) return 'invalid';
    const { min, max } = this.sweep.bounds,
      d = this.side;
    const x0 = Math.ceil(min[0] / d) - 1,
      x1 = Math.floor(max[0] / d),
      z0 = Math.ceil(min[2] / d) - 1,
      z1 = Math.floor(max[2] / d);
    if (x0 < -2147483648 || z0 < -2147483648 || x1 > 2147483647 || z1 > 2147483647)
      return 'unknown';
    const cells = (x1 - x0 + 1) * (z1 - z0 + 1);
    if (cells > 4096) return 'unknown';
    if (!this.charge(cells)) return 'truncated';
    for (let z = z0; z <= z1; z++)
      for (let x = x0; x <= x1; x++) if (!this.rows.get(z)?.has(x)) return 'unknown';
    for (let z = z0; z <= z1; z++)
      for (let x = x0; x <= x1; x++) {
        if (!this.visitCell(this.rows.get(z)!.get(x)!, q)) return 'truncated';
      }
    if (this.movers && !this.visit(this.movers, q, true)) return 'truncated';
    return this.count ? 'hit' : 'miss';
  }

  query(q: SpatialQuery): SpatialResult {
    if (this.reading) throw new Error('Recursive spatial query');
    this.reading = true;
    try {
      this.stats.calls++;
      this.count = 0;
      this.overflow = false;
      let status = this.scan(q);
      if (status === 'truncated') this.count = 0;
      else if (this.available && (status === 'hit' || status === 'miss')) {
        const stop =
          this.count && (q.limit === 1 || this.overflow)
            ? this.pool[this.count - 1]!.fraction
            : Infinity;
        const unknown = this.available(this.sweep, stop);
        if (unknown <= 1) {
          while (this.count && this.pool[this.count - 1]!.fraction >= unknown) this.count--;
          if (!this.count) status = 'unknown';
          this.overflow = this.count > 0;
        }
        if (q.limit === 1) this.overflow = false;
      }
      this.answer.status = this.overflow ? 'truncated' : status;
      if (this.answer.status === 'truncated') this.stats.incomplete++;
      const view = this.views[this.count]!;
      for (let i = 0; i < this.count; i++) view[i] = this.pool[i]!;
      this.answer.hits = view;
      return this.answer;
    } finally {
      this.reading = false;
      if (this.closing && !this.locked) this.dispose();
    }
  }

  dispose() {
    if (this.disposed) return;
    if (this.locked || this.reading) {
      this.closing = true;
      return;
    }
    this.disposed = true;
    this.rows.clear();
    this.keys.clear();
    this.dynamic.clear();
    this.movers = undefined;
  }
}
