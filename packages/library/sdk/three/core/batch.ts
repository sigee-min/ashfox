import { requireSimulationModule, type SimulationModule } from '../../spec/simulation';
import type { AshfoxHitZone } from './pose';

export type SimulationBatch =
  | {
      kind: 'pose' | 'hitzones';
      clips: Uint32Array;
      seconds: Float64Array;
      instances?: Float32Array;
    }
  | {
      kind: 'ray' | 'sweep';
      min: Float64Array;
      max?: Float64Array;
      displacement: Float64Array;
      mask: Uint32Array;
    }
  | { kind: 'route'; from: Int32Array; to: Int32Array; openings: Uint8Array; steps: number }
  | {
      kind: 'contacts';
      origins: Float64Array;
      directions: Float64Array;
      travel: Float64Array;
      shapes: Float64Array;
      radii: Float64Array;
      limit: number;
    };

export type RigBlock = { kind: 'rig'; bytes: Uint8Array; zones: readonly AshfoxHitZone[] };
// Scheduling only needs the transferable column. The worker owns the decoded layout.
type TransferBlock =
  RigBlock | { kind: 'record'; data: Uint8Array } | { kind: 'base' | 'cut' | 'spatial' | 'leaf' };
type BatchArray = Float32Array | Float64Array;
export type QueryCommand<T = TransferBlock> =
  | {
      type: 'install';
      generation: number;
      module?: SimulationModule;
      order: number[];
      changed: [number, T][];
    }
  | { type: 'release'; generation: number }
  | { type: 'run'; generation: number; batch: SimulationBatch };
type QueryReply = { generation: number; output?: BatchArray; error?: string };
type Exchange = (command: QueryCommand, transfer: ArrayBuffer[]) => Promise<QueryReply>;

/** One port per worker. The host owns startup, termination and error handling. */
export interface SimulationPort {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  start(): void;
  addEventListener(
    type: 'message',
    receive: (event: unknown) => void,
    options?: { once: boolean },
  ): void;
  removeEventListener(type: 'message', receive: (event: unknown) => void): void;
}

function batchSize(batch: SimulationBatch) {
  if ('clips' in batch) return batch.clips.length;
  if ('mask' in batch) return batch.mask.length;
  if ('steps' in batch) return batch.openings.length;
  return batch.travel.length;
}

function sliceBatch(batch: SimulationBatch, start: number, end: number, transfer: ArrayBuffer[]) {
  const n = batchSize(batch);
  const copy = { ...batch };
  for (const [key, column] of Object.entries(batch)) {
    if (!ArrayBuffer.isView(column)) continue;
    const stride =
      key === 'instances'
        ? 16
        : key === 'from' || key === 'to'
          ? 4
          : ['min', 'max', 'displacement', 'origins', 'directions', 'shapes'].includes(key)
            ? 3
            : 1;
    const values = column as Float64Array;
    if (values.length !== stride * n) throw new RangeError('Incomplete simulation column');
    const part = values.slice(start * stride, end * stride);
    Object.assign(copy, { [key]: part });
    transfer.push(part.buffer);
  }
  return copy;
}

/** Permits are shared with projection work. No job creates a nested pool. */
export class SimulationBudget {
  private used = 0;
  private readonly waiting = new Set<() => void>();
  /** Register one wakeup for a projection producer while all lanes are occupied. */
  tryAcquire(retry: () => void) {
    if (this.used === this.capacity) {
      this.waiting.add(retry);
      return;
    }
    this.waiting.delete(retry);
    return this.reserve(1);
  }
  constructor(readonly capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity < 1)
      throw new RangeError('Invalid worker budget');
  }
  reserve(request: number) {
    const n = Math.min(request, this.capacity - this.used);
    if (n <= 0 || !Number.isSafeInteger(n)) throw new RangeError('Simulation workers busy');
    this.used += n;
    let live = true;
    return {
      count: n,
      release: () => {
        if (!live) return;
        live = false;
        this.used -= n;
        for (const retry of this.waiting) {
          if (this.used === this.capacity) break;
          this.waiting.delete(retry);
          queueMicrotask(retry);
        }
      },
    };
  }
}

/** One host budget for projection and query scheduling across SDK consumers. */
export const simulationBudget = new SimulationBudget(
  typeof navigator === 'undefined' ? 1 : navigator.hardwareConcurrency || 1,
);

class QueryLane {
  private ids = new Set<number>();
  private generation = 0;
  private exchange: Exchange;
  private retirement?: Promise<void>;
  private installed?: QueryRoot;
  private free?: () => void;
  private readonly retire = () => {
    const free = this.free;
    this.detach();
    const generation = this.generation;
    this.generation = 0;
    this.ids.clear();
    this.retirement = this.exchange({ type: 'release', generation }, []).then(
      () => free?.(),
      () => free?.(),
    );
  };
  private detach() {
    this.installed?.lanes.delete(this.retire);
    this.installed = undefined;
    this.free = undefined;
  }
  private lost?: (error: Error) => void;
  constructor(port: SimulationPort) {
    const close = () => {
      this.lost?.(new Error('Simulation port closed'));
      this.free?.();
      this.detach();
    };
    if (typeof MessagePort !== 'undefined' && port instanceof MessagePort)
      port.addEventListener('close', close, { once: true });
    port.start();
    this.exchange = (command, transfer) =>
      new Promise((resolve, reject) => {
        this.lost = reject;
        const receive = (event: unknown) => {
          this.lost = undefined;
          const reply = (event as { data: QueryReply }).data;
          if (reply.error || reply.generation !== command.generation)
            reject(new Error(reply.error ?? 'Stale simulation reply'));
          else resolve(reply);
        };
        port.addEventListener('message', receive, { once: true });
        try {
          port.postMessage(command, transfer);
        } catch (error) {
          port.removeEventListener('message', receive);
          reject(error);
        }
      });
  }
  async read(
    generation: number,
    root: QueryRoot,
    blocks: Map<number, TransferBlock>,
    batch: SimulationBatch,
    transfer: ArrayBuffer[],
    signal?: AbortSignal,
  ) {
    if (this.retirement) await this.retirement;
    signal?.throwIfAborted();
    if (generation !== this.generation) {
      const free = await root.reserve?.();
      try {
        const changed: [number, TransferBlock][] = [];
        const copies: ArrayBuffer[] = [];
        const send = (bytes: Uint8Array) => {
          if (!(bytes.buffer instanceof ArrayBuffer)) return bytes;
          const copy = bytes.slice();
          copies.push(copy.buffer);
          return copy;
        };
        for (const [id, block] of blocks) {
          if (this.ids.has(id)) continue;
          if (block.kind === 'rig') changed.push([id, { ...block, bytes: send(block.bytes) }]);
          else if (block.kind === 'record')
            changed.push([id, { ...block, data: send(block.data) }]);
          else changed.push([id, block]);
        }
        await this.exchange(
          {
            type: 'install',
            generation,
            order: [...blocks.keys()],
            changed,
            module: this.generation ? undefined : requireSimulationModule(),
          },
          copies,
        );
      } catch (error) {
        free?.();
        throw error;
      }
      this.free?.();
      this.detach();
      if (free) {
        this.free = free;
        this.installed = root;
        root.lanes.add(this.retire);
      }
      this.ids = new Set(blocks.keys());
      this.generation = generation;
    }
    signal?.throwIfAborted();
    const result = await this.exchange({ type: 'run', generation, batch }, transfer);
    signal?.throwIfAborted();
    if (!result.output) throw new Error('Incomplete simulation batch');
    return result.output;
  }
}

type QueryRoot = {
  lanes: Set<() => void>;
  reserve?: () => Promise<() => void>;
  blocks: readonly TransferBlock[];
  users: number;
  drop?: () => void;
};
const queryRoots = new WeakMap<SimulationRevision, QueryRoot>();
function retainQuery(revision: SimulationRevision) {
  const root = queryRoots.get(revision);
  if (!root) throw new Error('Released simulation revision');
  root.users++;
  return root;
}
function dropQuery(root: QueryRoot) {
  if (!--root.users) {
    for (const retire of root.lanes) retire();
    root.drop?.();
  }
}
/** Release after submission. In-flight lanes retain references through acknowledgement. */
export class SimulationRevision {
  constructor(
    blocks: readonly TransferBlock[],
    drop?: () => void,
    cover?: SimulationRevision,
    reserve?: () => Promise<() => void>,
  ) {
    const child = cover && retainQuery(cover);
    queryRoots.set(this, {
      reserve: child?.reserve ?? reserve,
      lanes: new Set(),
      blocks: child ? [...blocks, ...child.blocks] : blocks,
      users: 1,
      drop: child
        ? () => {
            dropQuery(child);
            drop?.();
          }
        : drop,
    });
  }
  release() {
    const root = queryRoots.get(this);
    if (root) {
      queryRoots.delete(this);
      dropQuery(root);
    }
  }
}
export function immutableBytes(bytes: Uint8Array) {
  if (typeof SharedArrayBuffer === 'undefined') return Uint8Array.from(bytes);
  const block = new Uint8Array(new SharedArrayBuffer(bytes.length));
  block.set(bytes);
  return block;
}

export function pinRig(bytes: Uint8Array, zones: readonly AshfoxHitZone[] = []) {
  return new SimulationRevision([
    { kind: 'rig', bytes: immutableBytes(bytes), zones: structuredClone(zones) },
  ]);
}

export class SimulationWorkers {
  private readonly lanes: QueryLane[];
  private readonly ids = new WeakMap<object, number>();
  private readonly indexed = new WeakMap<QueryRoot, Map<number, TransferBlock>>();
  private serial = 0;
  private readonly active = new Set<QueryLane>();
  constructor(
    ports: readonly SimulationPort[],
    private readonly budget: SimulationBudget = simulationBudget,
  ) {
    if (!ports.length || new Set(ports).size !== ports.length)
      throw new RangeError('Expected dedicated simulation ports');
    this.lanes = ports.map((port) => new QueryLane(port));
  }
  private id(value: object) {
    let id = this.ids.get(value);
    if (!id) {
      if (!Number.isSafeInteger(++this.serial))
        throw new RangeError('Simulation generation exhausted');
      this.ids.set(value, (id = this.serial));
    }
    return id;
  }
  private index(root: QueryRoot) {
    let blocks = this.indexed.get(root);
    if (!blocks) {
      blocks = new Map(root.blocks.map((block) => [this.id(block), block]));
      this.indexed.set(root, blocks);
    }
    return blocks;
  }
  async run(revision: SimulationRevision, batch: SimulationBatch, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const free = this.lanes.filter((lane) => !this.active.has(lane));
    const n = batchSize(batch);
    if (!n) throw new RangeError('Empty simulation batch');
    const root = retainQuery(revision);
    let lease: ReturnType<SimulationBudget['reserve']> | undefined;
    let shared: ReturnType<SimulationBudget['reserve']> | undefined;
    let selected: QueryLane[] = [];
    try {
      const blocks = this.index(root);
      const generation = this.id(revision);
      lease = this.budget.reserve(Math.min(n, free.length));
      if (this.budget !== simulationBudget) shared = simulationBudget.reserve(lease.count);
      const { count } = shared ?? lease;
      selected = free.slice(0, count);
      for (const lane of selected) this.active.add(lane);
      const jobs = selected.map(async (lane, i) => {
        const start = Math.floor((n * i) / count),
          end = Math.floor((n * (i + 1)) / count);
        const transfer: ArrayBuffer[] = [];
        const part = sliceBatch(batch, start, end, transfer);
        return lane.read(generation, root, blocks, part, transfer, signal);
      });
      const rows = await Promise.allSettled(jobs);
      signal?.throwIfAborted();
      const parts = rows.map((r) => {
        if (r.status === 'rejected') throw r.reason;
        return r.value;
      });
      if (parts.length === 1) return parts[0]!;
      const size = parts.reduce((total, p) => total + p.length, 0);
      const out =
        parts[0] instanceof Float32Array ? new Float32Array(size) : new Float64Array(size);
      let offset = 0;
      for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
      }
      return out;
    } finally {
      for (const lane of selected) this.active.delete(lane);
      shared?.release();
      lease?.release();
      dropQuery(root);
    }
  }
}
