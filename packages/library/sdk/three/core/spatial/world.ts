import type { VoxelRuntime } from '../voxel/runtime';
import { SimulationRevision, type SimulationBatch } from '../batch';
import { requireSimulationModule } from '../../../spec/simulation';
import { regionalChunkKey, type RegionalRevision } from '../../../spec/regionalIndex';
import {
  SpatialSweep,
  spatialRooms,
  type SpatialQuery,
  type SpatialInstance,
  type SpatialResult,
  type SpatialHit,
} from '../../../spec/spatial';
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
  protected captureCoverage?: () => {
    read: (sweep: SpatialSweep, stop: number) => number;
    revision: SimulationRevision;
    release: () => void;
  };
  private readonly sweep = new SpatialSweep();
  private readonly pool: ContactSlot[];
  private readonly views: ContactSlot[][];
  private answer: Writable<SpatialResult>;
  private credit = { remaining: 0 };
  private allowance = 0;
  private count = 0;
  private overflow = false;
  private readers = 0;
  private reading = false;
  private disposed = false;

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
    this.credit.remaining = budget.frame;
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
    if (this.disposed) throw new Error('Disposed spatial world');
  }

  private resetAllowance() {
    this.credit.remaining = this.budget.frame - this.motionCost;
  }
  frame() {
    this.writable();
    if (this.readers) this.credit = { remaining: 0 };
    this.resetAllowance();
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
    const tree = indexInstances(
      instances,
      this.blockMeters,
      {
        min: [x * d, -Infinity, z * d],
        max: [(x + 1) * d, Infinity, (z + 1) * d],
      },
      this.clip,
    );
    const rooms = new Map<string, SpatialInstance>();
    for (const e of instances) if (e.interior?.rooms.length) rooms.set(e.id, e);
    return { x, z, tree, rooms };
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

  /** Pin trees, sampled poses and scale together. A reader has independent scratch. */
  pin() {
    this.writable();
    if (this.readers >= 8) throw new RangeError('Spatial pin capacity');
    const reader = new SpatialWorld(
      this.revision,
      this.blockMeters,
      this.side / this.blockMeters,
      this.budget,
    );
    for (const leaf of this.keys.values()) reader.installLeaf({ ...leaf });
    for (const id of this.dynamic.keys()) reader.dynamic.set(id, { cost: 0 });
    reader.movers = this.movers && captureTree(this.movers);
    let coverage = this.captureCoverage?.();
    reader.available = coverage?.read ?? this.available;
    reader.changes = this.changes;
    reader.credit = this.credit;
    reader.motionCost = this.motionCost;
    this.readers++;
    let live = true;
    let users = 1;
    const drop = () => {
      if (!--users) this.readers--;
    };
    const check = () => {
      if (!live) throw new Error('Released spatial revision');
    };
    return Object.freeze({
      revision: reader.revision,
      epoch: reader.epoch,
      query: (q: SpatialQuery) => {
        check();
        return reader.query(q);
      },
      mediumAt: (...args: Parameters<SpatialWorld['mediumAt']>) => {
        check();
        return reader.mediumAt(...args);
      },
      workers: () => {
        check();
        const revision = reader.workerRevision(drop, coverage?.revision);
        users++;
        return revision;
      },
      release: () => {
        if (!live) return;
        live = false;
        drop();
        coverage?.release();
        coverage = undefined;
        reader.dispose();
      },
    });
  }

  batch<T>(read: (world: Pick<SpatialWorld, 'query' | 'mediumAt' | 'epoch' | 'revision'>) => T) {
    const reader = this.pin();
    try {
      return read(reader);
    } finally {
      reader.release();
    }
  }

  private workerRevision(drop: () => void, coverage?: SimulationRevision) {
    const blocks: SpatialBlock[] = [
      {
        kind: 'spatial',
        revision: this.revision,
        meters: this.blockMeters,
        side: this.side,
        budget: this.budget,
        movers: this.movers && workerTree(this.movers),
        dynamic: [...this.dynamic.keys()],
      },
    ];
    for (const { x, z, tree } of this.keys.values()) {
      let block = tree && spatialBlocks.get(tree);
      if (!block || block.x !== x || block.z !== z) {
        block = { kind: 'leaf', x, z, tree: tree && workerTree(tree) };
        if (tree) spatialBlocks.set(tree, block);
      }
      blocks.push(block);
    }
    return new SimulationRevision(blocks, drop, coverage);
  }

  static fromBlocks(blocks: SpatialBlock[], runtime?: VoxelRuntime) {
    const head = blocks[0];
    if (head?.kind !== 'spatial') throw new Error('Missing spatial header');
    const world = new SpatialWorld(
      head.revision,
      head.meters,
      head.side / head.meters,
      head.budget,
    );
    for (const leaf of blocks)
      if (leaf.kind === 'leaf') world.installLeaf({ ...leaf, rooms: new Map() });
    if (runtime)
      world.available = (sweep, stop) => terrainCoverage(runtime.abi, sweep, head.meters, stop);
    world.movers = head.movers;
    for (const id of head.dynamic) world.dynamic.set(id, { cost: 0 });
    return (q: SpatialQuery) => {
      world.resetAllowance();
      return world.query(q);
    };
  }

  private charge(cost: number) {
    if (cost > this.allowance) return false;
    this.allowance -= cost;
    this.credit.remaining -= cost;
    this.stats.work += cost;
    return true;
  }

  private record(p: SpatialProxy, limit: number) {
    const h = this.sweep;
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
    hit.medium = p.medium;
    hit.interval = [p.min[1], p.max[1]];
    hit.distance = h.distance;
    hit.startOverlap = h.distance === 0;
    hit.fraction = this.sweep.travel ? h.distance / this.sweep.travel : 0;
    for (let j = 0; j < 3; j++) {
      (hit.point as [number, number, number])[j] = h.point[j]!;
      (hit.normal as [number, number, number])[j] = h.normal[j]!;
    }
    hit.velocity = p.entity.velocityAt?.(p.frame, hit.point) ?? stationaryVelocity;
  }

  private visit(node: SpatialTree, q: SpatialQuery, dynamic: boolean): boolean {
    if (!this.charge(1)) return false;
    if (!intersects(node, this.sweep.bounds)) return true;
    if ('left' in node)
      return this.visit(node.left, q, dynamic) && this.visit(node.right, q, dynamic);
    if (!dynamic && this.dynamic.has(node.entity.id)) return true;
    if (node.entity.id === q.exclude || !this.sweep.accepts(node.layer)) return true;
    const ground = q.path.kind === 'ground';
    if (ground && (node.layer === 'water' || node.layer === 'trigger')) return true;
    this.stats.candidates++;
    const size = (node.aligned ? 8 : node.points.length) * this.sweep.count;
    if (!this.charge(node.aligned && this.sweep.axial ? 4 : size * size)) return false;
    const h = this.sweep;
    if (!h.contact(node.points, node.aligned ? node.min : undefined, node.max)) return false;
    if (h.distance !== Infinity && (!ground || h.normal[1] > 0))
      this.record(node, Math.min(q.limit, this.pool.length));
    return true;
  }

  private visitCell({ tree }: Leaf, q: SpatialQuery) {
    return !tree || this.visit(tree, q, false);
  }

  private knownLayers({ x0, x1, z0, z1 }: NonNullable<ReturnType<SpatialSweep['tiles']>>) {
    for (const name of this.sweep.authored) {
      if (this.movers?.authored?.has(name)) continue;
      let known = false;
      for (let z = z0; z <= z1 && !known; z++)
        for (let x = x0; x <= x1; x++)
          if (this.rows.get(z)!.get(x)!.tree?.authored?.has(name)) {
            known = true;
            break;
          }
      if (!known) return false;
    }
    return true;
  }

  private scan(q: SpatialQuery): SpatialResult['status'] {
    if (this.disposed) return 'unknown';
    this.allowance = Math.min(this.credit.remaining, this.budget.call);
    if (!this.charge(1 + (q.layers?.length ?? 0))) return 'truncated';
    if (!this.sweep.prepare(q)) return 'invalid';
    const span = this.sweep.tiles(this.side);
    if (!span) return 'unknown';
    const { x0, z0, x1, z1 } = span;
    const cells = (x1 - x0 + 1) * (z1 - z0 + 1);
    if (!this.charge(cells)) return 'truncated';
    for (let z = z0; z <= z1; z++)
      for (let x = x0; x <= x1; x++) if (!this.rows.get(z)?.has(x)) return 'unknown';
    if (!this.knownLayers(span)) return 'invalid';
    for (let z = z0; z <= z1; z++)
      for (let x = x0; x <= x1; x++) {
        if (!this.visitCell(this.rows.get(z)!.get(x)!, q)) return 'truncated';
      }
    if (this.movers && !this.visit(this.movers, q, true)) return 'truncated';
    return this.count ? 'hit' : 'miss';
  }

  /** Sample a vertical probe in absolute metres. Unknown leaves preserve the previous contact. */
  mediumAt(origin: SpatialQuery['origin'], height = 0, previous?: SpatialHit['medium']) {
    const result = this.query({
      origin,
      probe: { kind: 'point' },
      path: height ? { kind: 'cast', direction: [0, 1, 0], travel: height } : { kind: 'overlap' },
      layers: ['water', 'terrain', 'structure'],
      limit: this.pool.length,
    });
    if (result.status !== 'hit' && result.status !== 'miss') return;
    const first = dominantMedium(result, origin[1], height);
    const medium = first?.medium;
    const weight = first?.weight ?? 0;
    const state = !medium ? 'dry' : weight === 1 ? 'submerged' : 'surface';
    const events: {
      phase: 'enter' | 'stay' | 'exit';
      medium: NonNullable<SpatialHit['medium']>;
    }[] = [];
    if (previous && previous.id !== medium?.id) events.push({ phase: 'exit', medium: previous });
    if (medium) events.push({ phase: medium.id === previous?.id ? 'stay' : 'enter', medium });
    return {
      state,
      medium,
      weight,
      events,
      surface: medium ? (medium.surface * this.blockMeters) / 2 : undefined,
    };
  }

  query(q: SpatialQuery): SpatialResult {
    requireSimulationModule();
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
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.available = undefined;
    this.captureCoverage = undefined;
    this.rows.clear();
    this.keys.clear();
    this.dynamic.clear();
    this.movers = undefined;
  }
}

type SpatialLeafBlock = {
  kind: 'leaf';
  x: number;
  z: number;
  tree?: SpatialTree;
};
export type SpatialBlock =
  | SpatialLeafBlock
  | {
      kind: 'spatial';
      revision: RegionalRevision;
      meters: number;
      side: number;
      budget: SpatialBudget;
      movers?: SpatialTree;
      dynamic: string[];
    };
const spatialBlocks = new WeakMap<SpatialTree, SpatialLeafBlock>();
function captureTree(tree: SpatialTree): SpatialTree {
  const min: [number, number, number] = [...tree.min],
    max: [number, number, number] = [...tree.max];
  if ('left' in tree)
    return {
      min,
      max,
      authored: tree.authored,
      left: captureTree(tree.left),
      right: captureTree(tree.right),
    };
  return {
    ...tree,
    update: undefined,
    min,
    max,
    points: tree.points.map((p) => [...p]),
  };
}
function workerTree(tree: SpatialTree): SpatialTree {
  if ('left' in tree)
    return {
      ...tree,
      left: workerTree(tree.left),
      right: workerTree(tree.right),
    };
  return { ...tree, update: undefined, entity: { id: tree.entity.id } };
}
export function openSpatialReader(blocks: SpatialBlock[], runtime?: VoxelRuntime) {
  const query = SpatialWorld.fromBlocks(blocks, runtime);
  return (batch: SimulationBatch) => {
    if (batch.kind !== 'contacts') throw new Error('Expected spatial contacts');
    const { origins, directions, travel, shapes, radii, limit } = batch;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      throw new RangeError('Invalid contact span');
    const stride = 2 + 7 * limit;
    const out = new Float64Array(stride * travel.length);
    const origin: [number, number, number] = [0, 0, 0],
      direction: [number, number, number] = [0, 0, 0],
      shape: [number, number, number] = [0, 0, 0];
    const path = { kind: 'cast' as const, direction, travel: 0 };
    const capsule = { kind: 'capsule' as const, axis: shape, radius: 0 };
    const box = { kind: 'box' as const, half: shape };
    const point = { kind: 'point' as const };
    const q: {
      origin: typeof origin;
      path: typeof path;
      probe: SpatialQuery['probe'];
      limit: number;
    } = { origin, path, probe: point, limit };
    for (let i = 0; i < travel.length; i++) {
      for (let k = 0; k < 3; k++) {
        origin[k] = origins[i * 3 + k]!;
        direction[k] = directions[i * 3 + k]!;
        shape[k] = shapes[i * 3 + k]!;
      }
      path.travel = travel[i]!;
      capsule.radius = radii[i]!;
      q.probe = capsule.radius ? capsule : shape[0] || shape[1] || shape[2] ? box : point;
      const result = query(q);
      const start = i * stride;
      out[start] = contactStatus[result.status];
      out[start + 1] = result.hits.length;
      for (let j = 0; j < result.hits.length; j++) {
        const h = result.hits[j]!,
          at = start + 2 + j * 7;
        out[at] = h.distance;
        out.set(h.point, at + 1);
        out.set(h.normal, at + 4);
      }
    }
    return out;
  };
}
const contactStatus = {
  invalid: -7,
  unknown: -8,
  truncated: -5,
  miss: 0,
  hit: 1,
};

/** The core resolves terrain availability using the exact same swept bounds as contacts. */
export function terrainCoverage(
  api: Pick<VoxelRuntime['abi'], 'known'>,
  { bounds: { min, max }, direction, travel, count, radius }: SpatialSweep,
  meters: number,
  stop: number,
  pin = 0,
) {
  return api.known(
    pin,
    min[0] / meters,
    min[1] / meters,
    min[2] / meters,
    max[0] / meters,
    max[1] / meters,
    max[2] / meters,
    (direction[0] * travel) / meters,
    (direction[1] * travel) / meters,
    (direction[2] * travel) / meters,
    count !== 1 || radius > 0,
    stop,
  );
}

function dominantMedium(result: SpatialResult, y: number, height: number) {
  const solids = result.hits
    .filter((h) => !h.medium && h.interval)
    .map((h) => h.interval!)
    .sort((a, b) => a[0] - b[0]);
  const weights = new Map<string, { medium: NonNullable<SpatialHit['medium']>; weight: number }>();
  for (const { medium, interval } of result.hits) {
    if (!medium || !interval) continue;
    let start = Math.max(y, interval[0]);
    const end = Math.min(y + height, interval[1]);
    let depth = 0;
    for (const [low, high] of solids) {
      if (high <= start || low > end) continue;
      depth += Math.max(0, low - start);
      start = high;
    }
    depth += Math.max(0, end - start);
    if (!depth && (start > end || (height && end > y))) continue;
    const weight = height ? Math.min(1, depth / height) : Number(y < interval[1]);
    if ((weights.get(medium.id)?.weight ?? -1) < weight) weights.set(medium.id, { medium, weight });
  }
  return [...weights.values()].sort(
    (a, b) => b.weight - a.weight || (a.medium.id < b.medium.id ? -1 : 1),
  )[0];
}
