import { compileSimulation, type SimulationInput } from '../../../spec/simulation';
import { SimulationRevision, immutableBytes, sameBytes } from '../batch';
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
  ready(): boolean;
  /** The commit whose pages follow. */
  revision?: number;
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
/** `from` is the oldest of the commits drawn as one. */
type VoxelCommit = {
  from?: number;
  revision: number;
  changes: readonly VoxelChange[];
  cut: number;
};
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
    if (sink && previous) {
      this.inherited = { revision: previous.revision, cut: previous.currentCut() };
      previous.followers.add(this);
      this.leader = previous;
      this.staged = true;
    }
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
    sources?: VoxelTileSources,
  ) {
    if (this.source) this.source.building = sources;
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
      const { revision, cut: priorCut } = this.inherited ?? {
        revision: previous.revision,
        cut: previous.currentCut(),
      };
      this.revisionValue = revision;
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
      previous?.memoryBytes ?? 0,
    );
    this.offset = voxelResult(offset);
    if (!voxelRange(abi.memory.buffer.byteLength, this.offset, 128, 8))
      throw new Error('Voxel generation refused');
    this.refresh();
    if (this.sink) {
      this.projector = new VoxelProjector((error) => {
        if (this.pendingProjection) return;
        this.projectionError = error;
        globalThis.reportError?.(error);
      });
      // The installation is in flight before a commit can start a projection of its own.
      const installed = this.schedule(undefined, previous?.memoryBytes ?? 0);
      for (const { changes, cut: restored } of this.later.splice(0)) this.follow(changes, restored);
      return installed;
    }
  }
  private readonly supports: VoxelCell[] = [];
  private readonly attachments = new Map<bigint, boolean>();
  private projector?: VoxelProjector;
  private workerBytes = 0;
  private projectedResident = 0;
  private lights = new Map<string, number>();
  private readonly module: WebAssembly.Module;
  private published = -1;
  /** The loaded cover refused a revision, and only a newly loaded cover draws it. */
  behind = false;
  /** Commits the picture has yet to draw, oldest first, within the edit budget. */
  private commits: VoxelCommit[] = [];
  /** Covers that load to replace this one. Each takes every commit. */
  private readonly followers = new Set<VoxelRuntime>();
  /** The cover this one still loads to replace. */
  private leader?: VoxelRuntime;
  /** While a replacement is about to be published, no further projection starts here. */
  private holds = 0;
  /** The newest commit a replacement draws before it is published. */
  private limit = Infinity;
  private staged = false;
  /** The cut a replacement was planned from, and what was committed before it opened. */
  private inherited?: { revision: number; cut: ReturnType<VoxelRuntime['currentCut']> };
  private later: Omit<VoxelCommit, 'revision'>[] = [];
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
    if (!this.projector || this.behind) return;
    const cells = changes.map(({ tile, x, y, z, before, after }) => ({
      tile,
      x,
      y,
      z,
      before,
      after,
    }));
    this.commits.push({ revision: this.revision, changes: cells, cut });
    let held = 0;
    for (const commit of this.commits) held += commit.changes.length;
    if (held > this.generation.edits) return this.lag();
    this.drain();
  }
  private drain() {
    if (this.pendingProjection || this.holds || !this.projector) return;
    const next = this.commits[0];
    if (next && next.revision <= this.limit)
      void this.schedule(this.staged ? this.gather() : this.commits.shift());
  }
  /** A cover not yet shown draws its waiting edits as one, so it catches up however many wait. */
  private gather(): VoxelCommit {
    let commit = this.commits.shift()!;
    if (commit.cut >= 0) return commit;
    const from = commit.revision;
    const cells = new Map<string, VoxelChange>();
    for (;;) {
      for (const change of commit.changes) {
        const key = [change.tile, change.x, change.y, change.z].join();
        const prior = cells.get(key);
        cells.set(key, prior ? { ...change, before: prior.before } : change);
      }
      const next = this.commits[0];
      if (!next || next.cut >= 0 || next.revision > this.limit) break;
      commit = this.commits.shift()!;
    }
    return { from, revision: commit.revision, changes: [...cells.values()], cut: -1 };
  }
  /** The commit the picture draws. */
  get drawn() {
    return this.published;
  }
  /** Commits wait here for a replacement to be shown. */
  get holding() {
    return this.holds > 0 && this.commits.length > 0;
  }
  /** Starts no projection until released. The one in flight still lands. */
  hold() {
    this.holds++;
    return () => {
      this.holds--;
      this.drain();
    };
  }
  /** A cover not yet shown draws up to this commit, and no later one until it is shown. */
  catchUp(revision: number) {
    this.limit = revision;
    this.drain();
    return this.settleProjection();
  }
  /** A cover takes commits only while it may still replace another. */
  private leave() {
    this.leader?.followers.delete(this);
    this.leader = undefined;
  }
  /** The cover is on screen. It draws the commits it has not drawn yet. */
  show() {
    this.leave();
    this.staged = false;
    this.limit = Infinity;
    this.drain();
  }
  /** Takes a commit of the cover this one replaces. A refusal discards this one. */
  private follow(changes: readonly VoxelChange[], cut: number) {
    if (!this.offset) this.later.push({ changes, cut });
    else if (!this.submit(this.revision, changes, [], cut)) this.lag();
  }
  private lag() {
    this.behind = true;
    this.commits = [];
    this.sink?.cancel();
    this.leave();
  }
  private schedule(edit?: VoxelCommit, held = 0) {
    const gap =
      !!edit && (this.published !== (edit.from ?? edit.revision) - 1 || !!this.projectionError);
    this.projectionError = undefined;
    const run = async (): Promise<void> => {
      try {
        await this.projectRevision(gap, held, edit);
      } catch (cause) {
        this.sink!.cancel();
        if (!edit) throw cause;
        if (!this.instance || !this.projector) return;
        this.commits = [];
        const error = new Error(
          'Voxel projection blocked: generation ' +
            this.generation.generation +
            ', committed ' +
            this.revision +
            ', published ' +
            this.published +
            ': ' +
            cause,
          { cause },
        );
        this.projectionError = error;
        // A cover not yet shown fails to whoever prepares it.
        if (!this.staged) globalThis.reportError?.(error);
      } finally {
        this.pendingProjection = undefined;
        this.drain();
      }
    };
    return (this.pendingProjection = Promise.resolve().then(run));
  }
  private async projectRevision(gap: boolean, held: number, edit?: VoxelCommit): Promise<void> {
    const projector = this.projector;
    if (!projector) throw new Error('Voxel Worker disposed');
    // An installation reads the newest cut, so it draws every commit before it.
    const revision = edit?.revision ?? this.revision;
    if (!edit) this.commits = [];
    const sent = this.supports.length;
    // A newly loaded cover installs. A shown one only follows its own picture.
    if (edit && gap) return this.lag();
    const job = edit ?? this.currentCut();
    const result = await projector.run({
      install: edit
        ? undefined
        : {
            module: this.module,
            records: this.source!.records,
            generation: this.source!.base.generation,
          },
      revision,
      held: held + this.instance!.memory.buffer.byteLength,
      ...job,
      supports: this.supports.slice(edit ? this.sentSupports : 0),
    });
    this.sentSupports = sent;
    if (!this.instance || !this.projector) return;
    if (result.behind) return this.lag();
    this.workerBytes = result.memory;
    await this.stage(result, !edit);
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
  private async stage(result: VoxelOutput, full: boolean) {
    const sink = this.sink!;
    // A shown cover publishes each commit. One not shown yet collects them.
    const publish = !full && !this.staged;
    // An edit writes its pages together. One write each would wait a frame
    // behind every other writer, such as a loading cover.
    const step = full ? 1 : 32;
    sink.revision = result.revision;
    for (let at = 0; at < result.pages.length; at += step) {
      await sink.write(() => {
        for (const data of result.pages.slice(at, at + step))
          if (this.instance && !this.behind && !this.upload(new Int32Array(data, 0, 18)))
            throw new Error('Voxel page refused');
      });
      if (!this.instance || this.behind) {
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
  get memoryBytes() {
    return this.abi.memory.buffer.byteLength + this.workerBytes;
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
        for (const cover of this.followers) cover.follow(changes, cut);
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
    this.projector?.dispose();
    this.projector = undefined;
    this.commits = [];
    this.workerBytes = 0;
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
    this.leave();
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

/** The held byte ranges a tile record was built from. */
export type VoxelTileSources = readonly (DataView | undefined)[];

/** The shown cover's record, if it still says the same. The same held ranges need no byte compare:
 * only within one installed world and generation, whose fixed residents fix the block ids. */
function unchangedRecord(
  old: VoxelCommand | undefined,
  bytes: Uint8Array,
  from: VoxelTileSources | undefined,
  sources: WeakMap<VoxelCommand, VoxelTileSources> | undefined,
) {
  if (!old) return;
  const held = sources!.get(old);
  if (from?.every((range, i) => range === held?.[i])) return old;
  if (sameBytes(old.data, bytes)) return old;
}

/** Record only the verified inputs needed to install a cover. Validation-only grid
 * and placement probes, pages, projection subscriptions and memory views never cross ports. */
class QuerySource {
  readonly base: CoverBase;
  private used = 0;
  readonly records: VoxelCommand[] = [];
  private readonly detached = new Set<bigint>();
  private admission = { pins: 0, bytes: 0 };
  private readers = 0;
  private current?: { revision: number; block: QueryCover };
  /** The sources of the tile record being registered. */
  building?: VoxelTileSources;
  /** Beside the records, which alone cross to the Workers. */
  private readonly sources = new WeakMap<VoxelCommand, VoxelTileSources>();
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
        const from = op === 'tile' ? this.building : undefined;
        const record: VoxelCommand = unchangedRecord(old, bytes, from, previous?.sources) ?? {
          kind: 'record',
          op,
          args,
          data: immutableBytes(bytes),
        };
        const value = (api[op] as (...args: number[]) => number)(...args);
        if (value >= 0) {
          if (key !== undefined) available.delete(key);
          this.used += length;
          this.records.push(record);
          if (from) this.sources.set(record, from);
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
        block: {
          kind: 'cut',
          cut: runtime.save(),
          detached: [...this.detached],
        },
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
  behind?: boolean;
  error?: string;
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
  declare private refusal: number;
  private result(n: number) {
    if (n >= 0) return n;
    this.refusal = n;
    throw new Error('Voxel ' + this.phase + ' refused (' + n + ')');
  }
  // What the loaded cover cannot draw: past the reserve, or beside a brick it
  // does not hold.
  private uncovered() {
    const resource = () => new Float64Array(this.abi.memory.buffer, this.abi.refused(), 10)[7];
    return [-5, -8, -12].includes(this.refusal) || (this.refusal === -11 && resource() === 2);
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
        // Its light is known also where a cell beside it is not loaded (-8).
        const id = this.abi.inspect(tile, x! + (j & 15), y! + (j >> 8), z! + ((j >> 4) & 15));
        if (id !== -8) this.result(id);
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
      this.refusal = 0;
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
        this.refusal = count;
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
      if (!job.install && this.uncovered()) out.behind = true;
      else out.error = String(error);
      out.pages = [];
      out.fields = [];
    }
    return out;
  }
}

class VoxelProjector {
  private readonly worker: Worker;
  private reject?: (error: Error) => void;
  private failure?: Error;
  constructor(private readonly failed: (error: Error) => void) {
    const url = URL.createObjectURL(
      new Blob(['new (' + VoxelProjectionKernel.toString() + ')()'], {
        type: 'text/javascript',
      }),
    );
    try {
      this.worker = new Worker(url, { name: 'Ashfox voxel projection' });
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
  run(job: VoxelJob) {
    const result = new Promise<VoxelOutput>((resolve, reject) => {
      if (this.failure) return reject(this.failure);
      const timer = setTimeout(() => this.stop(new Error('Voxel Worker timed out')), 30000);
      this.reject = (e) => {
        clearTimeout(timer);
        reject(e);
      };
      this.worker.onmessage = ({ data }: MessageEvent<VoxelOutput>) => {
        clearTimeout(timer);
        if (data.revision !== job.revision) return reject(new Error('Stale voxel Worker output'));
        if (data.error) return reject(new VoxelPageError(data.error));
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
    };
    void result.then(done, done);
    return result;
  }
  dispose(error = new Error('Voxel Worker disposed')) {
    this.worker.terminate();
    this.failure = error;
    this.reject?.(error);
  }
  private stop(error: Error) {
    this.dispose(error);
    this.failed(error);
  }
}
