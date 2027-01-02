import { compileSimulation, type SimulationInput } from '../../../spec/simulation';
import { SimulationRevision, immutableBytes } from '../batch';
import type { ModelBlock, ModelStates } from '../../../spec/gameNested';
import type { Box16 } from '../../../spec/regionalIndex';
import type { DeltaCell } from '../../../spec/gameplay/delta';
import {
  voxelRange,
  voxelResult,
  VoxelPageError,
  voxelInput,
  type VoxelRecordAbi,
} from '../../../spec/voxelRecords';
/** One complete page transaction per subscriber. All offsets are byte offsets. */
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
    /** The one sprig table of the module, in rows of eight words. */
    sprigs: Uint32Array,
  ): boolean;
  anchor(id: number, visible: boolean): void;
  supportChanged(changed: ReadonlyMap<bigint, boolean>): void;
  write(run: () => void): Promise<void>;
  replace(): void;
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
  project(): number;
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
  rain_top(x: number, y: number, z: number, exterior: bigint): number;
  field_page(slot: number): number;
  field_target(lo: number, hi: number, x: number, y: number, z: number, n: number): number;
  clear_fields(): void;
  environment_light(x: number, y: number, z: number): number;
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
type ProjectionInput = { changes: readonly VoxelChange[]; cut: number } | Set<string>;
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
/** A projection worker owns the remaining byte allowance until it returns a
 * measured allocation or is terminated. Generation identities stay local. */
export class VoxelMemory {
  pins = 0;
  private bytes = 0;
  private readonly records = new Map<VoxelCommand, number>();
  readonly live = new Set<VoxelRuntime>();
  readonly workers = new Set<VoxelProjector>();
  private pending: Promise<void> = Promise.resolve();
  held(except?: VoxelRuntime, projecting?: VoxelProjector) {
    let bytes = this.bytes;
    for (const runtime of this.live) if (runtime !== except) bytes += runtime.linearBytes;
    for (const worker of this.workers) if (worker !== projecting) bytes += worker.bytes;
    return bytes;
  }
  retain(old: VoxelCommand | undefined, op: VoxelCommand['op'], args: number[], data: Uint8Array) {
    if (old) {
      this.records.set(old, this.records.get(old)! + 1);
      return old;
    }
    if (this.held() + data.byteLength > 2 ** 29) throw new RangeError('Voxel residency capacity');
    this.bytes += data.byteLength;
    try {
      const record = { kind: 'record', op, args, data: immutableBytes(data) } as const;
      this.records.set(record, 1);
      return record;
    } catch (error) {
      this.bytes -= data.byteLength;
      throw error;
    }
  }
  release(records: VoxelCommand[]) {
    for (const record of records) {
      const refs = this.records.get(record)!;
      if (refs > 1) this.records.set(record, refs - 1);
      else {
        this.records.delete(record);
        this.bytes -= record.data.byteLength;
      }
    }
  }
  reserveWorker(bytes: number, records: VoxelCommand[]) {
    for (const record of records)
      if (record.data.buffer instanceof ArrayBuffer) bytes += record.data.byteLength;
    if (this.held() + bytes > 2 ** 29) throw new RangeError('Voxel worker capacity');
    this.bytes += bytes;
    for (const record of records) this.records.set(record, this.records.get(record)! + 1);
    return () => {
      this.bytes -= bytes;
      this.release(records);
    };
  }
  project<T>(run: () => Promise<T>) {
    const promise = this.pending.then(run);
    this.pending = promise.then(
      () => {},
      () => {},
    );
    return promise;
  }
}
interface VoxelGeneration extends VoxelBudget {
  memory?: VoxelMemory;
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
    return this.sink ? this.projectedResident : this.results[15]!;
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
    this.module = compileSimulation(bytes);
    const instance = new WebAssembly.Instance(this.module);
    const abi = instance.exports as WebAssembly.Exports & VoxelAbi;
    const prior = previous?.source;
    if (capture) this.source = new QuerySource(generation, prior);
    this.instance = this.source?.record(abi, prior) ?? abi;
    generation.memory?.live.add(this);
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
      capacity = v[15]!,
      sprigs = v[16]!,
      sprigWords = v[17]!;
    const memory = new Uint32Array(v.buffer);
    const n = memory.byteLength;
    if (
      count > capacity ||
      ranks > 63 ||
      rows > 2048 ||
      !voxelRange(n, words, count * 8, 4) ||
      (words !== 0 && !voxelRange(n, ends, 13 * 4, 4)) ||
      !voxelRange(n, fractions, ranks * 4, 4) ||
      !voxelRange(n, faces, rows * 12, 4) ||
      (!empty && !voxelRange(n, light, 4096, 1)) ||
      !voxelRange(n, shade, bytes, 1)
    )
      return false;
    return this.sink!.page(
      tile,
      memory,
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
      // Both instances of the module keep the table at the same address.
      new Uint32Array(this.instance!.memory.buffer, sprigs, sprigWords),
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
      const priorCut = previous.currentCut();
      cut = priorCut.cut;
      for (const c of priorCut.changes)
        voxelResult(this.abi.change(c.tile, c.x, c.y, c.z, c.before, c.after, 0));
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
      this.generation.memory?.held(this) ?? 0,
    );
    this.offset = voxelResult(offset);
    if (!voxelRange(abi.memory.buffer.byteLength, this.offset, 128, 8))
      throw new Error('Voxel generation refused');
    this.refresh();
    if (this.sink) {
      this.projector = previous?.projector ?? new VoxelProjector(this.generation.memory);
      this.projector.owners.add(this);
      return this.schedule();
    }
  }
  private readonly supports: VoxelCell[] = [];
  private readonly attachments = new Map<bigint, boolean>();
  private projector?: VoxelProjector;

  private projectedResident = 0;
  private lights = new Map<string, number>();
  private readonly module: WebAssembly.Module;
  private published = -1;
  private pending?: Set<string>;
  private sentSupports = 0;
  projectionError?: Error;
  pendingProjection?: Promise<void>;
  onPublished?: () => void;
  modelLight(tile: number, index: number) {
    return this.lights.get(tile + '/' + index) ?? 0;
  }
  supportChanged(changed: ReadonlyMap<bigint, boolean>) {
    for (const [id, present] of changed) {
      this.abi.attachment(id, present);
      this.attachments.set(id, present);
    }
    this.source?.attachments(changed);
    if (!this.pendingProjection) this.publishAttachments();
  }
  private publishAttachments() {
    this.sink?.supportChanged(this.attachments);
    this.attachments.clear();
  }
  private enqueue(changes: readonly VoxelChange[], cut: number) {
    if (!this.projector) return;
    if (this.pendingProjection) {
      const dirty = (this.pending ??= new Set<string>());
      for (const { tile, x, y, z } of changes) {
        if (dirty.size >= this.generation.pages) break;
        dirty.add([tile, x >> 4, y >> 4, z >> 4].join('/'));
      }
    } else {
      const cells = changes.map(({ tile, x, y, z, before, after }) => ({
        tile,
        x,
        y,
        z,
        before,
        after,
      }));
      void this.schedule({ changes: cells, cut });
    }
  }
  private schedule(edit?: ProjectionInput) {
    const revision = this.revision;
    const gap = this.published !== revision - 1 || !!this.projectionError;
    this.projectionError = undefined;
    const run = async (): Promise<void> => {
      try {
        const memory = this.generation.memory;
        const project = () =>
          this.projectRevision(revision, gap, memory?.held(this, this.projector) ?? 0, edit);
        await (memory && edit ? memory.project(project) : project());
      } catch (cause) {
        this.sink!.cancel();
        if (!edit) throw cause;
        if (!this.instance || !this.projector || revision !== this.revision) return;
        const error = new Error(
          'Voxel projection blocked: generation ' +
            this.generation.generation +
            ', committed ' +
            revision +
            ', published ' +
            this.published +
            ': ' +
            cause,
          { cause },
        );
        this.projectionError = error;
        globalThis.reportError?.(error);
      } finally {
        this.pendingProjection = undefined;
        const next = this.pending;
        this.pending = undefined;
        if (next && this.instance) this.schedule(next);
      }
    };
    return (this.pendingProjection = Promise.resolve().then(run));
  }
  private async projectRevision(
    revision: number,
    gap: boolean,
    held: number,
    edit?: ProjectionInput,
  ) {
    const projector = this.projector;
    if (!projector) throw new Error('Voxel Worker disposed');
    // A replacement cover shares the one subscriber. It can displace
    // the installed WASM state, never the still visible GPU bindings.
    while (projector.flight) await projector.flight;
    if (!this.instance || this.projector !== projector || revision !== this.revision) return;
    const sent = this.supports.length;
    // Coalescing discards intermediate commands. The current snapshot
    // covers the entire dirty union, including bricks emptied by undo.
    const full = !edit || edit instanceof Set || gap || projector.installed !== this;
    const job = full ? this.currentCut() : edit;
    const result = await projector.run(this, {
      install: !full
        ? undefined
        : {
            module: this.module,
            records: this.source!.records,
            generation: this.source!.base.generation,
          },
      revision,
      held: held + this.instance!.memory.buffer.byteLength,
      ...job,
      supports: this.supports.slice(full ? 0 : this.sentSupports),
    });
    this.sentSupports = sent;
    if (!this.instance || !this.projector || revision !== this.revision) return;

    if (full && edit) this.sink!.replace();
    await this.stage(result, !!edit, full);
  }
  private currentCut() {
    this.refresh();
    const rows: VoxelChange[] = [];
    const api = this.instance!;
    const count = voxelResult(api.save(0, 0));
    for (let i = 0; i < count; i++) {
      if (i) voxelResult(api.save(i, 0));
      const v = this.results;
      rows.push({
        tile: v[0]!,
        x: v[1]!,
        y: v[2]!,
        z: v[3]!,
        before: v[4]!,
        after: v[5]!,
      });
    }
    return { changes: rows, cut: this.results[6]! };
  }
  environmentLight(x: number, y: number, z: number) {
    return this.published === this.revision ? this.abi.environment_light(x, y, z) : -2;
  }
  private async stage(result: VoxelOutput, publish: boolean, full: boolean) {
    const sink = this.sink!;
    for (const data of result.pages) {
      await sink.write(() => {
        if (
          this.instance &&
          result.revision === this.revision &&
          !this.upload(new Int32Array(data, 0, 18))
        )
          throw new Error('Voxel page refused');
      });
      if (!this.instance || result.revision !== this.revision) {
        sink.cancel();
        return;
      }
    }
    for (const row of result.anchors) sink.anchor((row >>> 1) - 1, (row & 1) !== 0);
    if (!sink.ready()) throw new Error('Voxel projection refused');
    if (full) this.abi.clear_fields();
    for (const [lo, hi, x, y, z, data] of result.fields) {
      const at = voxelResult(this.abi.field_target(lo, hi, x, y, z, data.byteLength / 2));
      if (data.byteLength)
        new Uint8Array(this.abi.memory.buffer, at, data.byteLength).set(new Uint8Array(data));
    }
    this.refresh();
    this.published = result.revision;
    this.projectedResident = result.resident;
    this.lights = result.models;
    if (publish) {
      this.publishAttachments();
      sink.publish();
      this.onPublished?.();
    }
  }
  support(c: VoxelCell) {
    voxelAddress(c);
    const required = voxelResult(this.abi.support(c.tile, c.x, c.y, c.z));
    this.supports.push(c);
    const i = this.supports.length - 1;
    if (required > 65535) this.sink?.anchor(i, false);
    return required & 65535;
  }
  get revision() {
    return this.revisionValue;
  }
  get linearBytes() {
    return this.instance?.memory.buffer.byteLength ?? 0;
  }
  get memoryBytes() {
    return this.linearBytes + (this.projector?.bytes ?? 0);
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
        this.enqueue(changes, cut);
      }
      return accepted;
    } finally {
      this.busy = false;
      if (this.instance) this.refresh();
    }
  }
  async settleProjection() {
    while (this.pendingProjection) await this.pendingProjection;
  }
  stopProjection() {
    this.projector?.release(this);
    this.projector = undefined;
    this.pending = undefined;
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
    this.generation.memory?.live.delete(this);
    this.instance.memory.grow(0);
    this.instance = undefined;
    this.source?.release();
    this.source = undefined;
    this.words = new Uint32Array(0);
    this.results = new Float64Array(0);
    this.stopProjection();
    this.sink?.dispose();
  }
}
export type { VoxelPoint, VoxelPageSink, VoxelGeneration, VoxelDeltaCell };

type CoverOp = 'palette' | 'block' | 'demand' | 'tile';
type VoxelCommand = {
  kind: 'record';
  op: CoverOp;
  args: number[];
  data: Uint8Array;
};
export type CoverBase = { kind: 'base'; generation: VoxelGeneration };
export type QueryCut = {
  kind: 'cut';
  cut: ReturnType<VoxelRuntime['save']>;
  detached: bigint[];
};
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
  readonly base: CoverBase;
  private used = 0;
  readonly records: VoxelCommand[] = [];
  private readonly detached = new Set<bigint>();
  private readonly admission: VoxelMemory;
  private readers = 1;
  private current?: { revision: number; block: QueryCover };
  constructor(generation: VoxelGeneration, previous?: QuerySource) {
    const { blocks: _, memory, ...settings } = generation;
    this.admission = memory ?? previous?.admission ?? new VoxelMemory();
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
        const shared =
          old && old.data.length === length && old.data.every((x, i) => x === bytes[i])
            ? old
            : undefined;
        const record = this.admission.retain(shared, op, args, bytes);
        this.records.push(record);
        const value = (api[op] as (...args: number[]) => number)(...args);
        if (key !== undefined) available.delete(key);
        this.used += length;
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
  release() {
    if (!--this.readers) this.admission.release(this.records);
  }
  pin(runtime: VoxelRuntime) {
    const admission = this.admission;
    // Pin the immutable cover once, even when simultaneous jobs read different edits.
    if (admission.pins >= 8) throw new RangeError('Simulation pin capacity');
    if (this.current?.revision !== runtime.revision)
      this.current = {
        revision: runtime.revision,
        block: {
          kind: 'cut',
          cut: runtime.save(),
          detached: [...this.detached],
        },
      };
    admission.pins++;

    this.readers++;
    const bytes = runtime.linearBytes;
    return new SimulationRevision(
      [this.base, this.current.block, ...this.records],
      () => {
        admission.pins--;
        this.release();
      },
      undefined,
      () => admission.project(async () => admission.reserveWorker(bytes, this.records)),
    );
  }
}
type VoxelJob = {
  install?: {
    module: WebAssembly.Module;
    records: readonly VoxelCommand[];
    generation: VoxelGeneration;
  };
  revision: number;
  held: number;
  changes: readonly VoxelChange[];
  cut: number;
  supports: VoxelCell[];
};
interface VoxelOutput {
  revision: number;
  pages: ArrayBuffer[];
  fields: [number, number, number, number, number, ArrayBuffer][];
  anchors: number[];
  models: Map<string, number>;
  resident: number;
  memory: number;
  error?: string;
  intrinsic?: boolean;
}

// Self-contained because the installed SDK is a single module. Only verified
// cover records and committed cells cross this port, never cues or WebGL objects.
class VoxelProjectionKernel {
  declare private abi: VoxelAbi;
  declare private offset: number;
  declare private sequence: number;
  declare private phase: string;
  constructor() {
    const port = globalThis as typeof globalThis & {
      onmessage: (e: MessageEvent<VoxelJob>) => void;
      postMessage: (out: VoxelOutput, transfer: ArrayBuffer[]) => void;
    };
    port.onmessage = ({ data }) => {
      const out = this.project(data);
      port.postMessage(out, [...out.pages, ...out.fields.map((row) => row[5])]);
    };
  }
  private result(n: number) {
    if (n < 0) throw new Error('Voxel ' + this.phase + ' refused (' + n + ')');
    return n;
  }
  private input(data: Uint8Array) {
    const at = this.result(this.abi.reserve(data.length));
    new Uint8Array(this.abi.memory.buffer, at, data.length).set(data);
  }
  private install(
    { module, records, generation: g }: NonNullable<VoxelJob['install']>,
    held: number,
    initial: VoxelJob,
  ) {
    this.abi = new WebAssembly.Instance(module).exports as WebAssembly.Exports & VoxelAbi;
    for (const { op, data, args } of records) {
      this.input(data);
      this.result((this.abi[op] as (...args: number[]) => number)(...args));
    }
    for (const deck of g.decks ?? []) this.result(this.abi.deck(...deck));
    const encoder = new TextEncoder();
    for (const c of initial.changes)
      this.result(this.abi.change(c.tile, c.x, c.y, c.z, c.before, c.after, 0));
    this.sequence = initial.revision;
    this.input(encoder.encode(g.world + g.digest));
    this.offset = this.result(
      this.abi.open(
        encoder.encode(g.world).length,
        g.generation,
        g.pages,
        g.edits,
        g.steps,
        this.sequence,
        initial.cut,
        held,
      ),
    );
  }
  private page(i: number, available: number) {
    const ptr = this.result(this.abi.page(i));
    const source = this.abi.memory.buffer;
    const row = new Int32Array(source, ptr, 18);
    const fields = [
      [1, row[2]! * 8],
      [3, row[4]! * 4],
      [5, row[6]! * 12],
      [7, row[7] ? 4096 : 0],
      [8, row[9]!],
      [14, row[1] ? 52 : 0],
    ] as const;
    const size = fields.reduce((sum, [, n]) => sum + n, 72);
    if (size > available) throw new Error('Voxel staging capacity exceeded');
    const data = new ArrayBuffer(size);
    const header = new Int32Array(data, 0, 18);
    header.set(row);
    let at = 72;
    for (const [k, n] of fields) {
      if (n) new Uint8Array(data, at, n).set(new Uint8Array(source, row[k]!, n));
      header[k] = (n || k === 1) && row[k] ? at : 0;
      at += n;
    }
    return data;
  }
  private models(out: VoxelOutput) {
    for (let tile = 0; ; tile++) {
      const ptr = this.abi.model_page(tile);
      if (ptr < 0) break;
      if (!ptr) continue;
      const ids = new Uint16Array(this.abi.memory.buffer, ptr, 4096);
      const values = new Float64Array(this.abi.memory.buffer, this.offset, 16);
      const [x, y, z] = values.slice(10, 13).map((v) => 16 * v);
      for (let j = 0; j < ids.length; j++) {
        if (!ids[j]) continue;
        this.result(this.abi.inspect(tile, x! + (j & 15), y! + (j >> 8), z! + ((j >> 4) & 15)));
        if (values[4]) out.models.set(tile + '/' + j, values[4]);
      }
    }
  }
  private fields(out: VoxelOutput, full: boolean, bytes: number) {
    this.phase = 'light';
    for (let i = 0; ; i++) {
      const ptr = this.result(this.abi.field_page(i));
      if (!ptr) break;
      const source = this.abi.memory.buffer;
      const v = new Float64Array(source, this.offset, 6);
      const length = v[5]! * 2;
      if (full && !length) continue;
      bytes += length;
      if (bytes + source.byteLength > 2 ** 29) throw new Error('Voxel staging capacity exceeded');
      out.fields.push([
        v[0]!,
        v[1]!,
        v[2]!,
        v[3]!,
        v[4]!,
        new Uint8Array(source, ptr, length).slice().buffer,
      ]);
    }
  }
  private project(job: VoxelJob) {
    const out: VoxelOutput = {
      revision: job.revision,
      pages: [],
      fields: [],
      anchors: [],
      models: new Map(),
      resident: 0,
      memory: 0,
    };
    try {
      this.phase = 'installation';
      if (job.install) this.install(job.install, job.held, job);
      for (const c of job.supports) this.result(this.abi.support(c.tile, c.x, c.y, c.z));
      this.phase = 'commit';
      if (!job.install) {
        this.abi.begin();
        for (const c of job.changes)
          this.result(
            this.abi.change(c.tile, c.x, c.y, c.z, c.before, c.after, Number(job.cut >= 0)),
          );
        this.result(this.abi.apply(this.sequence, job.cut, 0));
        this.sequence++;
      }
      this.phase = job.install ? 'snapshot' : 'incremental';
      const count = this.abi.project();
      if (count === -11 || count === -12) {
        const row = new Float64Array(this.abi.memory.buffer, this.abi.refused(), 10);
        out.intrinsic = count === -12 || row[7] === 0;
        throw new Error(
          'Voxel brick [' +
            row.subarray(0, 3) +
            '] ' +
            (count === -12
              ? 'missing sky sample [' + row.subarray(3, 6) + ']'
              : 'capacity exceeded ' + row[5] + ' / ' + row[6]),
        );
      }
      this.result(count);
      out.resident = new Float64Array(this.abi.memory.buffer, this.offset, 16)[15]!;
      this.phase = 'page';
      let bytes = job.held;
      for (let i = 0; i < count; i++) {
        const data = this.page(i, 2 ** 29 - bytes - this.abi.memory.buffer.byteLength);
        bytes += data.byteLength;
        out.pages.push(data);
      }
      for (let i = 0; ; i++) {
        const row = this.result(this.abi.anchor(i));
        if (!row) break;
        out.anchors.push(row);
      }
      this.phase = 'model';
      this.models(out);
      this.fields(out, !!job.install, bytes);
      out.memory = this.abi.memory.buffer.byteLength;
    } catch (error) {
      out.memory = this.abi?.memory.buffer.byteLength ?? 0;
      out.error = String(error);
      out.pages = [];
      out.fields = [];
    }
    return out;
  }
}

class VoxelProjector {
  bytes = 0;
  private readonly worker: Worker;
  readonly owners = new Set<VoxelRuntime>();
  installed?: VoxelRuntime;
  flight?: Promise<void>;
  release(owner: VoxelRuntime) {
    if (this.installed === owner) this.installed = undefined;
    this.owners.delete(owner);
    if (!this.owners.size) this.stop();
  }
  private reject?: (error: Error) => void;
  private failure?: Error;
  constructor(private readonly memory?: VoxelMemory) {
    const url = URL.createObjectURL(
      new Blob(['new (' + VoxelProjectionKernel.toString() + ')()'], {
        type: 'text/javascript',
      }),
    );
    try {
      this.worker = new Worker(url, { name: 'Ashfox voxel projection' });
      memory?.workers.add(this);
    } finally {
      URL.revokeObjectURL(url);
    }
    this.worker.onerror = (event) => {
      event.preventDefault();
      this.stop(new Error('Voxel Worker failed: ' + event.message));
    };
    this.worker.addEventListener('messageerror', () =>
      this.stop(new Error('Voxel Worker lost output')),
    );
  }
  run(owner: VoxelRuntime, job: VoxelJob) {
    this.installed = owner;
    const result = new Promise<VoxelOutput>((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      const timer = setTimeout(() => this.stop(new Error('Voxel Worker timed out')), 30000);
      this.reject = (e) => {
        clearTimeout(timer);
        reject(e);
      };
      this.worker.onmessage = ({ data }: MessageEvent<VoxelOutput>) => {
        clearTimeout(timer);
        this.bytes = data.memory;
        if (data.revision !== job.revision) return reject(new Error('Stale voxel Worker output'));
        if (data.error) return reject(new VoxelPageError(data.error, !!data.intrinsic));
        resolve(data);
      };
      try {
        this.worker.postMessage(job);
      } catch (e) {
        clearTimeout(timer);
        reject(e);
      }
    });
    const done = () => {
      this.worker.onmessage = null;
      this.reject = undefined;
      this.flight = undefined;
    };
    this.flight = result.then(done, done);
    return result;
  }
  private stop(error = new Error('Voxel Worker disposed')) {
    this.worker.terminate();
    this.memory?.workers.delete(this);
    this.bytes = 0;
    this.failure = error;
    this.reject?.(error);
    for (const owner of this.owners) {
      if (owner.pendingProjection) continue;
      owner.projectionError = error;
      globalThis.reportError?.(error);
    }
  }
}
