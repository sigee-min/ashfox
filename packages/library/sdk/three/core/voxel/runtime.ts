import type { ModelBlock, ModelStates } from '../../../spec/gameNested';
import type { Box16 } from '../../../spec/regionalIndex';
import type { DeltaCell } from '../../../spec/gameplay/delta';
import {
  voxelRange,
  voxelResult,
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
  current(): boolean;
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
  demand(x: number, y: number, z: number): number;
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
  refused(): number;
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
  change(
    tile: number,
    x: number,
    y: number,
    z: number,
    before: number,
    after: number,
    replay: number,
  ): number;
  apply(revision: number, cut: number): number;
  cell_box(tile: number, x: number, y: number, z: number, index: number): number;
  known(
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
  inspect(tile: number, x: number, y: number, z: number): number;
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
  save(index: number): number;
}

interface VoxelCell {
  tile: number;
  x: number;
  y: number;
  z: number;
}
interface VoxelChange extends VoxelCell {
  before: number;
  after: number;
}
interface VoxelDeltaCell extends DeltaCell {
  placement: bigint;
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
class VoxelRuntime {
  private instance?: VoxelAbi;
  private words = new Uint32Array(0);
  private results = new Float64Array(0);
  private readonly snapshot = new Float64Array(16);
  private offset = 0;
  private busy = false;
  private lifetime?: AbortSignal;
  private readonly release = () => this.dispose();
  private bakedPages = 0;
  private readonly inserted = new Set<number>();
  private readonly stagedPages = new Map<number, boolean>();
  get resident() {
    return this.bakedPages + this.inserted.size;
  }
  private commitPages() {
    for (const [tile, live] of this.stagedPages) {
      if (live) this.inserted.add(tile);
      else this.inserted.delete(tile);
    }
    this.stagedPages.clear();
  }
  failure = 0;
  private revisionValue = 0;
  private readonly names: string[] = [];
  readonly ids = new Map<string, number>();
  private readonly placements: bigint[] = [];
  private readonly origins = new Map<bigint, number>();
  private readonly encoder = new TextEncoder();
  constructor(
    bytes: BufferSource,
    private readonly generation: VoxelGeneration,
    private readonly sink: VoxelPageSink,
  ) {
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
      arena: {
        page: this.upload.bind(this),
        anchor: (id: number, visible: number) => sink.anchor(id, visible !== 0),
        ready: () => {
          try {
            return sink.ready() && this.instance !== undefined;
          } catch {
            // Never unwind through a borrowed guest transaction.
            return false;
          }
        },
      },
    });
    this.instance = instance.exports as WebAssembly.Exports & VoxelAbi;
  }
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
  private upload(
    tile: number,
    words: number,
    count: number,
    fractions: number,
    ranks: number,
    faces: number,
    rows: number,
    light: number,
    shade: number,
    bytes: number,
    x: number,
    y: number,
    z: number,
    empty: number,
    ends: number,
    capacity: number,
  ) {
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
    if (tile >= this.placements.length) this.stagedPages.set(tile, !empty);
    try {
      return this.sink.page(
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
    } catch {
      return false;
    }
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
    this.names[id] = name;
    if (state && !this.ids.has(name)) this.ids.set(name, id);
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
    if (demand) this.bakedPages++;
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
      const n = voxelResult(previous.abi.save(0));
      previous.refresh();
      const data = previous.results;
      cut = data[6]!;
      for (let i = 0; i < n; i++) {
        if (i) voxelResult(previous.abi.save(i));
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
    if (offset === -11) {
      const at = new Float64Array(abi.memory.buffer, abi.refused(), 3);
      throw new Error('Voxel capacity exceeded at brick [' + at.join(',') + ']');
    }
    this.offset = voxelResult(offset);
    if (!voxelRange(abi.memory.buffer.byteLength, this.offset, 128, 8) || !this.sink.ready())
      throw new Error('Voxel generation refused');
    this.commitPages();
    this.words = new Uint32Array(abi.memory.buffer);
    this.results = new Float64Array(abi.memory.buffer, this.offset, 16);
  }
  support(c: VoxelCell) {
    voxelAddress(c);
    return voxelResult(this.abi.support(c.tile, c.x, c.y, c.z));
  }
  get revision() {
    return this.revisionValue;
  }
  get memoryBytes() {
    return this.abi.memory.buffer.byteLength;
  }
  get output() {
    this.refresh();
    this.snapshot.set(this.results);
    return this.snapshot;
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
  save(): VoxelCut {
    const { world, digest } = this.generation;
    const cells: VoxelDeltaCell[] = [];
    const count = voxelResult(this.abi.save(0));
    this.refresh();
    const v = this.results;
    for (let i = 0; i < count; i++) {
      if (i) voxelResult(this.abi.save(i));
      cells.push({
        placement: this.placements[v[0]!]!,
        cell: [v[1]!, v[2]!, v[3]!],
        before: this.names[v[4]!],
        after: this.names[v[5]!],
      });
    }
    return { world, digest, revision: v[6]!, cells };
  }
  edit(expected: number, changes: readonly VoxelChange[], occupants: readonly VoxelBounds[]) {
    return this.submit(expected, changes, occupants, -1);
  }
  restore(expected: number, cut: VoxelCut, occupants: readonly VoxelBounds[]) {
    if (cut.world !== this.generation.world || cut.digest !== this.generation.digest)
      throw new Error('Wrong voxel product');
    if (cut.cells.length > this.generation.edits) {
      this.failure = -5;
      return false;
    }
    const changes = cut.cells.map(({ placement, cell, before, after }) => ({
      tile: this.origins.get(placement) ?? -1,
      x: cell[0],
      y: cell[1],
      z: cell[2],
      before: before === undefined ? 0 : (this.ids.get(before) ?? -1),
      after: after === undefined ? 0 : (this.ids.get(after) ?? -1),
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
    if (!this.sink.current()) {
      this.failure = -8;
      return false;
    }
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
    }
    for (let i = 0; i < occupants.length; i++) {
      const { min, max } = occupants[i]!;
      api.occupant(min[0], min[1], min[2], max[0], max[1], max[2]);
    }
    this.busy = true;
    let accepted = false;
    try {
      this.failure = api.apply(voxelInteger(expected), cut);
      accepted = this.failure >= 0;
      if (accepted) {
        this.commitPages();
        this.sink.publish();
        this.revisionValue++;
      }
      return accepted;
    } finally {
      this.busy = false;
      if (this.instance) this.refresh();
      if (!accepted) {
        this.stagedPages.clear();
        this.sink.cancel();
      }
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
    this.instance = undefined;
    this.words = new Uint32Array(0);
    this.results = new Float64Array(0);
    this.sink.dispose();
  }
}
export { VoxelRuntime };
export type { VoxelPoint, VoxelPageSink, VoxelGeneration };
