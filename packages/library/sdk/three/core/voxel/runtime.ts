import { compileSimulation, type SimulationInput } from '../../../spec/simulation';
import { SimulationRevision, immutableBytes } from '../batch';
import type { ModelBlock, ModelStates } from '../../../spec/gameNested';
import type { Box16 } from '../../../spec/regionalIndex';
import type { DeltaCell } from '../../../spec/gameplay/delta';
import {
  voxelRange,
  voxelResult,
  voxelPageResult,
  VoxelPageError,
  voxelInput,
  type VoxelRecordAbi,
} from '../../../spec/voxelRecords';
/** One WebAssembly instance per resident generation. All offsets are byte offsets. */
interface VoxelPageSink {
  page(
    tile: number,
    memory: Uint32Array,
    words: number,
    count: number,
    fractions: number,
    ranks: number,
    faces: number,
    rows: number,
    light: number,
    shade: number,
    bytes: number,
    at: VoxelPoint,
    empty: boolean,
    ends: number,
    capacity: number,
  ): boolean;
  anchor(id: number, visible: boolean): void;
  supportChanged(changed: ReadonlyMap<bigint, boolean>): void;
  ready(): boolean;
  publish(): void;
  cancel(): void;
  dispose(): void;
}
interface VoxelAbi extends VoxelRecordAbi {
  block(
    palette: number,
    state: number,
    mask: number,
    emission: number,
    loss: number,
    openings: number,
    navigation: number,
    flags: number,
    r: number,
    g: number,
    b: number,
    nameLength: number,
  ): number;
  deck(x: number, y: number, z: number, u: number, v: number, w: number): number;
  regions(leaves: number, held: number, bytes: number, concurrency: number): number;
  demand(count: number): number;
  tile(
    x: number,
    y: number,
    z: number,
    palette: number,
    demand: number,
    length: number,
    w: number,
    h: number,
    d: number,
  ): number;
  open(
    split: number,
    generation: number,
    pages: number,
    edits: number,
    steps: number,
    sequence: number,
    cut: number,
    held: number,
  ): number;
  support(tile: number, x: number, y: number, z: number): number;
  begin(): void;
  occupant(x: number, y: number, z: number, a: number, b: number, c: number): void;
  resolve(blockId: number, facing: number, state: number): number;
  change(
    tile: number,
    x: number,
    y: number,
    z: number,
    before: number,
    after: number,
    replay: number,
  ): number;
  cue(index: number): number;
  pin(): number;
  release(pin: number): number;
  pinned(pin: number, tile: number, x: number, y: number, z: number): number;
  project(full: number): number;
  page(slot: number): number;
  anchor(index: number): number;

  apply(revision: number, cut: number, cancelled: number): number;
  cell_box(tile: number, x: number, y: number, z: number, index: number): number;
  known(
    pin: number,
    x: number,
    y: number,
    z: number,
    a: number,
    b: number,
    c: number,
    dx: number,
    dy: number,
    dz: number,
    movement: boolean,
    stop: number,
  ): number;
  room_view(tile: number, x: number, y: number, z: number): number;
  in_view(x: number, y: number, z: number, a: number, b: number, c: number): number;
  inspect(tile: number, x: number, y: number, z: number): number;
  attachment(id: bigint, present: boolean): void;
  trace(
    ray: number,
    x: number,
    y: number,
    z: number,
    a: number,
    b: number,
    c: number,
    dx: number,
    dy: number,
    dz: number,
    mask: number,
  ): number;
  route(
    tile: number,
    x: number,
    y: number,
    z: number,
    end: number,
    a: number,
    b: number,
    c: number,
    openings: number,
  ): number;
  visit(index: number): number;
  save(index: number, diff: number): number;
  model_page(tile: number): number;
}

interface VoxelCell {
  tile: number;
  x: number;
  y: number;
  z: number;
}
interface VoxelChange extends VoxelCell {
  cues?: number;
  before: number;
  after: number;
}
interface VoxelDeltaCell extends DeltaCell {
  placement: bigint;
  before: number;
  after: number;
}
interface VoxelCut {
  world: string;
  digest: string;
  revision: number;
  cells: readonly VoxelDeltaCell[];
}
interface VoxelBudget {
  pages: number;
  edits: number;
  steps: number;
}
export interface VoxelModelBlock {
  name: string;
  model: string;
  states?: ModelStates;
  block: ModelBlock;
}
interface VoxelGeneration extends VoxelBudget {
  decks?: readonly [number, number, number, number, number, number][];
  blocks?: readonly VoxelModelBlock[];
  world: string;
  digest: string;
  generation: number;
}
type VoxelPoint = readonly [number, number, number];
interface VoxelBounds {
  min: VoxelPoint;
  max: VoxelPoint;
}

function voxelInteger(n: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw new RangeError('Invalid voxel integer');
  return n;
}
function voxelAddress(c: VoxelCell) {
  voxelInteger(c.tile, 0, 0x7fffffff);
  voxelInteger(c.x, -2147483648, 2147483647);
  voxelInteger(c.y, -2147483648, 2147483647);
  voxelInteger(c.z, -2147483648, 2147483647);
}
/** One instance owns one generation. Input bytes are borrowed only during each call.
 * Save returns owned data. Dispose releases all pins and detaches borrowed WASM views. */
export class VoxelRuntime {
  private instance?: VoxelAbi;
  private source?: QuerySource;
  private words = new Uint32Array(0);
  private results = new Float64Array(0);
  private readonly snapshot = new Float64Array(16);
  private offset = 0;
  private busy = false;
  private lifetime?: AbortSignal;
  private readonly release = () => this.dispose();
  get resident() {
    this.refresh();
    return this.results[15]!;
  }
  failure = 0;
  private revisionValue = 0;
  readonly definitions = new Map<string, number>();
  private readonly placements: bigint[] = [];
  private readonly origins = new Map<bigint, number>();
  private readonly encoder = new TextEncoder();
  constructor(
    bytes: SimulationInput,
    private readonly generation: VoxelGeneration,
    private readonly sink?: VoxelPageSink,
    capture = true,
    previous?: VoxelRuntime,
  ) {
    const instance = new WebAssembly.Instance(compileSimulation(bytes));
    const abi = instance.exports as WebAssembly.Exports & VoxelAbi;
    const prior = previous?.source;
    if (capture) this.source = new QuerySource(generation, prior);
    this.instance = this.source?.record(abi, prior) ?? abi;
  }
  /** Own immutable installation blocks independently of edits and eviction. */
  pinQueries() {
    if (!this.source || !this.instance || !this.offset)
      throw new Error('Voxel generation unavailable');
    return this.source.pin(this);
  }
  /** Borrowed until memory growth or disposal. Reacquire views after every WASM call. */
  get abi() {
    if (!this.instance || this.busy) throw new Error('Voxel generation unavailable');
    return this.instance;
  }
  private refresh() {
    if (!this.instance) throw new Error('Voxel generation unavailable');
    const buffer = this.instance.memory.buffer;
    if (buffer !== this.words.buffer) {
      this.words = new Uint32Array(buffer);
      if (this.offset) this.results = new Float64Array(buffer, this.offset, 16);
    }
  }
  private upload(v: Int32Array) {
    const tile = v[0]!,
      words = v[1]!,
      count = v[2]!,
      fractions = v[3]!,
      ranks = v[4]!,
      faces = v[5]!,
      rows = v[6]!,
      light = v[7]!,
      shade = v[8]!,
      bytes = v[9]!,
      x = v[10]!,
      y = v[11]!,
      z = v[12]!,
      empty = v[13]!,
      ends = v[14]!,
      capacity = v[15]!;
    this.refresh();
    const n = this.words.byteLength;
    if (
      count > capacity ||
      ranks > 63 ||
      rows > 2048 ||
      !voxelRange(n, words, count * 8, 4) ||
      (words !== 0 && !voxelRange(n, ends, 13 * 4, 4)) ||
      !voxelRange(n, fractions, ranks * 4, 4) ||
      !voxelRange(n, faces, rows * 12, 4) ||
      !voxelRange(n, light, 4096, 1) ||
      !voxelRange(n, shade, bytes, 1)
    )
      return false;
    return this.sink!.page(
      tile,
      this.words,
      words,
      count,
      fractions,
      ranks,
      faces,
      rows,
      light,
      shade,
      bytes,
      [x, y, z],
      !!empty,
      ends,
      capacity,
    );
  }
  block(
    name: string,
    palette: number,
    state: number,
    mask: number,
    emission: number,
    loss: number,
    openings: number,
    navigation: number,
    flags: number,
    albedo: VoxelPoint,
    boxes?: readonly Box16[],
  ) {
    const text = this.encoder.encode(name);
    const bytes = boxes ? new Uint8Array(text.length + 48 * boxes.length) : text;
    if (boxes) {
      bytes.set(text);
      const view = new DataView(bytes.buffer, text.length);
      boxes.forEach((box, i) =>
        box.forEach((value, j) => view.setFloat64(i * 48 + j * 8, value, true)),
      );
    }
    const id = voxelResult(
      voxelInput(this.abi, bytes).block(
        palette,
        state,
        mask,
        emission,
        loss,
        openings,
        navigation,
        flags,
        albedo[0],
        albedo[1],
        albedo[2],
        text.length,
      ),
    );
    if (!this.definitions.has(name)) this.definitions.set(name, this.definitions.size + 1);
    return id;
  }
  tile(
    at: VoxelPoint,
    index: number,
    bytes: Uint8Array,
    placement: bigint,
    demand: number,
    length: number,
    size?: VoxelPoint,
  ) {
    const tile = voxelResult(
      voxelInput(this.abi, bytes).tile(
        at[0],
        at[1],
        at[2],
        index,
        demand,
        length,
        size?.[0] ?? 0,
        size?.[1] ?? 0,
        size?.[2] ?? 0,
      ),
    );
    this.placements[tile] = placement;
    if (!this.origins.has(placement)) this.origins.set(placement, tile);
    return tile;
  }
  open(previous?: VoxelRuntime) {
    let cut = 0;
    if (previous) {
      const prior = previous.generation;
      if (
        prior.world !== this.generation.world ||
        prior.digest !== this.generation.digest ||
        prior.generation !== this.generation.generation
      )
        throw new Error('Stale voxel generation');
      this.revisionValue = previous.revision;
      const n = voxelResult(previous.abi.save(0, 0));
      previous.refresh();
      const data = previous.results;
      cut = data[6]!;
      for (let i = 0; i < n; i++) {
        if (i) voxelResult(previous.abi.save(i, 0));
        voxelResult(this.abi.change(data[0]!, data[1]!, data[2]!, data[3]!, data[4]!, data[5]!, 0));
      }
    }
    const { world, digest, generation, pages, edits, steps } = this.generation;
    for (const n of [pages, edits, steps]) voxelInteger(n, 1, 0x7fffffff);
    for (const deck of this.generation.decks ?? []) voxelResult(this.abi.deck(...deck));
    const abi = voxelInput(this.abi, this.encoder.encode(world + digest));
    const offset = abi.open(
      this.encoder.encode(world).length,
      voxelInteger(generation),
      pages,
      edits,
      steps,
      this.revisionValue,
      cut,
      previous?.memoryBytes ?? 0,
    );
    this.offset = voxelResult(offset);
    if (!voxelRange(abi.memory.buffer.byteLength, this.offset, 128, 8))
      throw new Error('Voxel generation refused');
    this.refresh();
    if (this.sink) this.project(abi, true);
  }
  private anchors = 0;
  private projection?: { published: number; retry: boolean; error: Error };
  get projectionError() {
    return this.projection?.error;
  }
  supportChanged(changed: ReadonlyMap<bigint, boolean>) {
    for (const [id, present] of changed) this.abi.attachment(id, present);
    this.source?.attachments(changed);
    this.sink?.supportChanged(changed);
  }
  retryProjection() {
    if (this.projection?.retry && this.instance && !this.busy) this.project(this.instance);
  }
  private project(abi: VoxelAbi, initial = false) {
    const sink = this.sink!;
    const full = initial || !!this.projection;
    let page: Int32Array | undefined;
    try {
      const count = voxelPageResult(abi, abi.project(Number(full)));
      for (let i = 0; i < count; i++) {
        const ptr = voxelPageResult(abi, abi.page(i));
        page = new Int32Array(abi.memory.buffer, ptr, 16);
        if (!this.upload(page)) throw new Error('Voxel page refused');
        page = undefined;
      }
      for (let i = 0; ; i++) {
        const row = voxelResult(abi.anchor(i));
        if (!row) break;
        sink.anchor((row >>> 1) - 1, (row & 1) !== 0);
      }
      if (!sink.ready()) throw new Error('Voxel projection refused');
      if (!initial) sink.publish();
      this.projection = undefined;
    } catch (cause) {
      sink.cancel();
      if (initial) throw cause;
      // A full subscription can reclaim pending slots. Only a new edit or
      // replacement cover can change the inputs after that attempt fails.
      const retry = !full && !(cause instanceof VoxelPageError && cause.intrinsic);
      const published = this.projection?.published ?? this.revision - 1;
      const stage = page ? `upload tile ${page[0]} brick [${page.subarray(10, 13)}]` : 'projection';
      const error = new Error(
        `Voxel ${stage} ${retry ? 'pending full refresh' : 'blocked'}: generation ${this.generation.generation}, committed ${this.revision}, published ${published}: ${cause}`,
        { cause },
      );
      this.projection = { published, retry, error };
      // Report outside the transaction so a listener cannot reject a committed edit.
      queueMicrotask(() => globalThis.reportError?.(error));
    }
  }
  support(c: VoxelCell) {
    voxelAddress(c);
    const required = voxelResult(this.abi.support(c.tile, c.x, c.y, c.z));
    const i = this.anchors++;
    if (required > 65535) this.sink?.anchor(i, false);
    return required & 65535;
  }
  get revision() {
    return this.revisionValue;
  }
  get memoryBytes() {
    return this.abi.memory.buffer.byteLength;
  }
  /** Scratch copy, overwritten by the next output read. */
  get output() {
    this.refresh();
    this.snapshot.set(this.results);
    return this.snapshot;
  }
  /** Hold this revision across commits. Release explicitly when finished.
   * The reader keeps its snapshot across residency changes until release. */
  pin() {
    let abi: VoxelAbi | undefined = this.abi;
    const pin = voxelResult(abi.pin());
    return Object.freeze({
      revision: this.revision,
      sample: (c: VoxelCell) => {
        voxelAddress(c);
        if (!abi) throw new Error('Released voxel snapshot');
        const value = abi.pinned(pin, c.tile, c.x, c.y, c.z);
        return value === -10 || value === -8 ? undefined : voxelResult(value);
      },
      release: () => {
        if (!abi) throw new Error('Released voxel snapshot');
        const result = voxelResult(abi.release(pin));
        abi = undefined;
        return result;
      },
    });
  }
  sample(c: VoxelCell) {
    voxelAddress(c);
    const id = this.abi.inspect(c.tile, c.x, c.y, c.z);
    return id === -10 || id === -8 ? undefined : voxelResult(id);
  }
  bounds(c: VoxelCell, index: number) {
    voxelAddress(c);
    return voxelResult(this.abi.cell_box(c.tile, c.x, c.y, c.z, index)) ? this.output : undefined;
  }
  trace(min: VoxelPoint, max: VoxelPoint | undefined, v: VoxelPoint, mask: number) {
    const end = max ?? min;
    const value = this.abi.trace(
      Number(!max),
      min[0],
      min[1],
      min[2],
      end[0],
      end[1],
      end[2],
      v[0],
      v[1],
      v[2],
      voxelInteger(mask, 0, 0xffffffff),
    );
    return value === -8 ? undefined : voxelResult(value);
  }
  route(a: VoxelCell, b: VoxelCell, openings = false) {
    voxelAddress(a);
    voxelAddress(b);
    return voxelResult(
      this.abi.route(a.tile, a.x, a.y, a.z, b.tile, b.x, b.y, b.z, Number(openings)),
    );
  }
  visit(cursor: number) {
    return voxelResult(this.abi.visit(voxelInteger(cursor, 1, 0x7fffffff) - 1));
  }
  save(diff = false): VoxelCut {
    const { world, digest } = this.generation;
    const cells: VoxelDeltaCell[] = [];
    const row = (index: number) => this.abi.save(index, Number(diff));
    const count = voxelResult(row(0));
    this.refresh();
    const v = this.results;
    for (let i = 0; i < count; i++) {
      if (i) voxelResult(row(i));
      cells.push({
        placement: this.placements[v[0]!]!,
        cell: [v[1]!, v[2]!, v[3]!],
        before: v[4]!,
        after: v[5]!,
        blockId: v[7]!,
        facing: v[8]! & 3,
        state: v[8]! >> 2,
      });
    }
    return { world, digest, revision: v[6]!, cells };
  }
  edit(expected: number, changes: readonly VoxelChange[], occupants: readonly VoxelBounds[]) {
    return this.submit(expected, changes, occupants, -1);
  }
  restore(
    expected: number,
    cut: Omit<VoxelCut, 'cells'> & {
      cells: readonly (DeltaCell & { placement: bigint })[];
    },
    occupants: readonly VoxelBounds[],
  ) {
    if (cut.world !== this.generation.world || cut.digest !== this.generation.digest)
      throw new Error('Wrong voxel product');
    if (cut.cells.length > this.generation.edits) {
      this.failure = -5;
      return false;
    }
    const changes = cut.cells.map(({ placement, cell, blockId, facing, state }) => ({
      tile: this.origins.get(placement) ?? -1,
      x: cell[0],
      y: cell[1],
      z: cell[2],
      before: blockId,
      after: state * 4 + facing,
    }));
    return this.submit(expected, changes, occupants, voxelInteger(cut.revision));
  }
  private submit(
    expected: number,
    changes: readonly VoxelChange[],
    occupants: readonly VoxelBounds[],
    cut: number,
  ) {
    this.failure = -5;
    if (changes.length > this.generation.edits || occupants.length > this.generation.steps)
      return false;
    const api = this.abi;
    api.begin();
    for (let i = 0; i < changes.length; i++) {
      const c = changes[i]!;
      voxelAddress(c);
      voxelResult(
        api.change(
          c.tile,
          c.x,
          c.y,
          c.z,
          voxelInteger(c.before, 0, 65535),
          voxelInteger(c.after, 0, 65535),
          Number(cut >= 0),
        ),
      );
      for (let k = 0; k < (c.cues ?? 0); k++) voxelResult(api.cue(i));
    }
    for (let i = 0; i < occupants.length; i++) {
      const { min, max } = occupants[i]!;
      api.occupant(min[0], min[1], min[2], max[0], max[1], max[2]);
    }
    this.busy = true;

    try {
      this.failure = api.apply(
        voxelInteger(expected),
        cut,
        Number(this.lifetime?.aborted ?? false),
      );
      const accepted = this.failure >= 0;
      if (accepted) {
        this.revisionValue++;
        if (this.sink) this.project(api);
      }
      return accepted;
    } finally {
      this.busy = false;
      if (this.instance) this.refresh();
    }
  }
  retainUntil(signal: AbortSignal) {
    this.lifetime = signal;
    signal.addEventListener('abort', this.release, { once: true });
  }
  dispose() {
    if (!this.instance) return;
    this.lifetime?.removeEventListener('abort', this.release);
    this.lifetime = undefined;
    // Detach every outstanding view, including views retained by projection callbacks.
    this.instance.memory.grow(0);
    this.instance = undefined;
    this.source = undefined;
    this.words = new Uint32Array(0);
    this.results = new Float64Array(0);
    this.projection = undefined;
    this.sink?.dispose();
  }
}
export type { VoxelPoint, VoxelPageSink, VoxelGeneration, VoxelDeltaCell };

type CoverOp = 'palette' | 'block' | 'demand' | 'tile';
type VoxelCommand = { kind: 'record'; op: CoverOp; args: number[]; data: Uint8Array };
export type CoverBase = { kind: 'base'; generation: VoxelGeneration };
export type QueryCut = { kind: 'cut'; cut: ReturnType<VoxelRuntime['save']>; detached: bigint[] };
export type QueryCover = CoverBase | VoxelCommand | QueryCut;

function recordKey(op: CoverOp, args: number[], data: Uint8Array) {
  const id =
    op === 'tile'
      ? new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(0, true)
      : 0n;
  return op + '/' + id + '/' + args.join('/');
}

/** Record only the verified inputs needed to install a cover. Validation-only grid
 * and placement probes, pages, projection subscriptions and memory views never cross ports. */
class QuerySource {
  private readonly base: CoverBase;
  private used = 0;
  private readonly records: VoxelCommand[] = [];
  private readonly detached = new Set<bigint>();
  private admission = { pins: 0, bytes: 0 };
  private readers = 0;
  private current?: { revision: number; block: QueryCover };
  constructor(generation: VoxelGeneration, previous?: QuerySource) {
    if (previous) this.admission = previous.admission;
    const { blocks: _, ...settings } = generation;
    this.base = { kind: 'base', generation: structuredClone(settings) };
  }
  attachments(changed: ReadonlyMap<bigint, boolean>) {
    for (const [id, present] of changed) {
      if (present) this.detached.delete(id);
      else this.detached.add(id);
    }
    this.current = undefined;
  }
  record(api: VoxelRuntime['abi'], previous?: QuerySource) {
    const available = new Map(
      previous?.records.map((record) => [recordKey(record.op, record.args, record.data), record]),
    );
    let offset = 0,
      length = 0;
    const source = {
      ...api,
      reserve(n: number) {
        length = n;
        return (offset = api.reserve(n));
      },
    };
    for (const op of ['palette', 'block', 'demand', 'tile'] as const) {
      source[op] = (...args: number[]) => {
        if (this.used + length > 2 ** 29) throw new RangeError('Simulation cover capacity');
        const bytes = new Uint8Array(api.memory.buffer, offset, length);
        const key = available.size ? recordKey(op, args, bytes) : undefined;
        const old = key === undefined ? undefined : available.get(key);
        const record: VoxelCommand =
          old && old.data.length === length && old.data.every((x, i) => x === bytes[i])
            ? old
            : { kind: 'record', op, args, data: immutableBytes(bytes) };
        const value = (api[op] as (...args: number[]) => number)(...args);
        if (value >= 0) {
          if (key !== undefined) available.delete(key);
          this.used += length;
          this.records.push(record);
        }
        return value;
      };
    }
    return {
      ...source,
      open: (...args: Parameters<typeof api.open>) => {
        available.clear();
        return api.open(...args);
      },
    };
  }
  pin(runtime: VoxelRuntime) {
    const admission = this.admission;
    // Pin the immutable cover once, even when simultaneous jobs read different edits.
    const retained = admission.bytes + (this.readers ? 0 : this.used);
    if (admission.pins >= 8 || retained > 2 ** 29) throw new RangeError('Simulation pin capacity');
    if (this.current?.revision !== runtime.revision)
      this.current = {
        revision: runtime.revision,
        block: { kind: 'cut', cut: runtime.save(), detached: [...this.detached] },
      };
    admission.pins++;
    admission.bytes = retained;
    this.readers++;
    return new SimulationRevision([this.base, this.current.block, ...this.records], () => {
      admission.pins--;
      if (!--this.readers) admission.bytes -= this.used;
    });
  }
}
