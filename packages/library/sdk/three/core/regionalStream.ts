/**
 * Decides which tiles of a regional world are loaded, drawn and dropped.
 *
 * Owner: three/core. What a tile is made of belongs to the host.
 * Guarantees:
 * - What is shown covers every root exactly once, after every step. A tile gives way to its
 *   children, or tiles to their ancestor, only when all that replaces them is ready, in one step.
 * - A request that is no longer wanted is aborted and its late result is dropped.
 * - A failed tile stays visible through what covers it and is tried again, later each time.
 * - A budget too small for all that is wanted completes one swap after another.
 * - Requests, bytes in flight, uploads per step and resident bytes are bounded.
 * - What the host reads beside the tiles waits behind every tile, within the same bounds.
 * - Rooms take precedence over refinement. Within each, nearer comes first. A visible group
 *   gives way only after its parent can cover it.
 */
import { RegionalLinkError } from './regionalPrograms';
import {
  regionalTileKey,
  regionalFineSlack,
  selectRegionalTiles,
  type RegionalIndex,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';

/** A read that is no tile. `start` takes it off what `behind` offers. */
export interface RegionalRead {
  readonly bytes: number;
  readonly start: () => Promise<void>;
}

export interface RegionalUsage {
  readsInFlight(): Iterable<Promise<void>>;
  usage(): { resident: number; count: number; bytes: number };
}
interface RegionalHost<Loaded, Mounted> {
  /** Bytes that loading the tile fetches. */
  readonly peers?: Set<RegionalUsage>;
  readonly resume?: () => Promise<void>;
  readonly available?: () => boolean;
  readonly requestBytes: (tile: RegionalTileRecord) => number;
  readonly load: (tile: RegionalTileRecord, signal: AbortSignal) => Promise<Loaded>;
  /** Bytes the tile will hold once mounted. */
  readonly residentBytes: (loaded: Loaded) => number;
  /** Puts a loaded tile on the GPU, hidden. `null`: no room until something is released. */
  readonly mount: (tile: RegionalTileRecord, loaded: Loaded) => Mounted | null;
  readonly show: (mounted: Mounted, shown: boolean) => void;
  readonly release: (mounted: Mounted) => void;
  readonly failed?: (tile: RegionalTileRecord, reason: string) => void;
  /** The next read that waits behind the tiles. */
  readonly behind?: () => RegionalRead | undefined;
  /** Resolves once what has been mounted can be drawn at once; `undefined` when it can now. */
  readonly linked?: (
    current: () => boolean,
    data: Mounted,
    signal: AbortSignal,
  ) => Promise<void> | undefined;
}

interface RegionalBudget {
  readonly requests: number;
  readonly requestBytes: number;
  /** Tiles mounted in one step, and their bytes. */
  readonly uploads: number;
  readonly uploadBytes: number;
  /**
   * Bytes of uploaded tiles and of what else is held. A refinement leaves a quarter of it free, so
   * that moving away has room for the coarser replacement.
   */
  readonly residentBytes: number;
}

export interface RegionalStreamStats {
  readonly shown: number;
  /** Largest projected displacement of a shown way edge in physical pixels. */
  readonly wayErrorPixels: number | null;
  readonly prepared: boolean;
  readonly budgetBlocked: boolean;
  readonly wayTilesOverLimit: number;
  /** The displayed cover meets the requested projection now, independent of prefetch. */
  readonly readyForView: boolean;
  readonly ready: number;
  readonly loading: number;
  /** Wanted tiles whose last load failed. */
  readonly failed: number;
  readonly lastError: string | null;
  readonly requestBytes: number;
  readonly residentLimit: number;
  readonly dependencyLimit?: number;
  readonly residentBytes: number;
  /** Tiles mounted by the last step. */
  readonly uploads: number;
  readonly tileRequests: number;
  readonly tileUploadBytes: number;
  readonly uploadMs?: number;
  readonly uploadAllowanceMs?: number;
  readonly peakUploadMs?: number;
  readonly uploadOverruns?: number;
  readonly queuedUploads?: number;
  readonly dependencyBytes?: number;
  /** Tile slots submitted for fenced retirement in this generation. */
  readonly retiredSlots?: number;
  /** Editable pages and their halo, independent of the regional tile pools. */
  readonly voxelPages?: number;
  readonly voxelGpuBytes?: number;
  readonly voxelWasmBytes?: number;
  readonly voxelUploadPeak?: number;
  /** The latest committed revision is still waiting for a complete draw. */
  readonly voxelProjectionError?: Error;
}

interface RegionalFailure {
  attempts: number;
  retryAt: number;
  reason: string;
}

class RegionalNode<Loaded, Mounted> {
  phase:
    | { age: number; failure?: RegionalFailure }
    | { abort: AbortController; failure?: RegionalFailure }
    | { abort: AbortController; loaded: Loaded }
    | {
        abort: AbortController;
        value: Mounted;
        bytes: number;
        viewOnly: boolean;
        linking: boolean;
        used: number;
      } = { age: 0 };

  constructor(
    readonly key: string,
    readonly tile: RegionalTileRecord,
  ) {}

  get mounted() {
    return 'value' in this.phase ? this.phase : undefined;
  }

  get failure() {
    return 'failure' in this.phase ? this.phase.failure : undefined;
  }
}

const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const REFINE_SHARE = 0.75;

const parentKey = (tile: RegionalTileRecord): string =>
  regionalTileKey(tile.level + 1, Math.floor(tile.x / 2), Math.floor(tile.z / 2));

const childKeys = ({ level, x, z, children }: RegionalTileRecord): string[] =>
  [0, 1, 2, 3]
    .filter((child) => children & (1 << child))
    .map((child) => regionalTileKey(level - 1, 2 * x + (child & 1), 2 * z + (child >> 1)));

class RegionalStream<Loaded, Mounted> {
  private preparation?: Set<string>;
  private budgetBlocked = false;
  private margin = true;
  private roots: readonly string[];
  private readonly unseen = new Set<string>();
  private clipped = false;
  bounded = false;
  // Keep horizon tiles outside the authored rectangle out of a shared cover.
  private clip(keys: readonly string[]): readonly string[] {
    if (!this.bounded) return keys;
    const b = this.index.header.bounds;
    const visit = (key: string): string[] => {
      const tile = this.index.tiles.get(key)!;
      const size = 2 ** tile.level,
        x = tile.x * size,
        z = tile.z * size;
      if (x >= b.maxTx || x + size <= b.minTx || z >= b.maxTz || z + size <= b.minTz) return [];
      if (x >= b.minTx && x + size <= b.maxTx && z >= b.minTz && z + size <= b.maxTz) return [key];
      return childKeys(tile).flatMap(visit);
    };
    return keys.flatMap(visit);
  }
  private entering?: ReadonlySet<string>;
  private constrained = false;
  private inView?: (tile: RegionalTileRecord) => boolean;
  private readonly pixels = new Map<string, number>();
  private scale?: (tile: RegionalTileRecord) => number;
  private readonly nodes = new Map<string, RegionalNode<Loaded, Mounted>>();
  private readonly visible = new Set<string>();
  /** Reads retain their charge until settlement, even after cancellation. Links have no charge. */
  private readonly work = new Map<Promise<void>, number | undefined>();
  private target: Set<string>;
  /** Keys of every tile with a target below it. */
  private above = new Set<string>();
  private wanted: RegionalNode<Loaded, Mounted>[] = [];
  private clock = 0;
  private replacement?: { key: string; room: boolean };
  private resident = 0;
  private uploads = 0;
  private tileRequests = 0;
  private tileUploadBytes = 0;
  private get budgetError() {
    return this.budgetBlocked ? 'The minimum regional cover exceeds the resident budget' : null;
  }
  private disposed = false;
  private rank: (tile: RegionalTileRecord) => number = () => 0;

  constructor(
    private readonly index: RegionalIndex,
    private readonly host: RegionalHost<Loaded, Mounted>,
    private readonly budget: RegionalBudget,
    private readonly now: () => number,
  ) {
    host.peers?.add(this);
    // Without a view there is no proof for any displaced edge.
    this.roots = selectRegionalTiles(index, [0, 0], 0);
    this.target = new Set(this.roots);
  }

  /** The preparation belongs to this generation. It is never an authorization for
   * a different camera: the host checks the view and retarget rechecks the cover. */
  prepare(
    scale?: (tile: RegionalTileRecord) => number,
    eye: readonly [number, number] = [0, 0],
    reach = 0,
  ): void {
    this.preparation =
      scale &&
      new Set(
        this.clip(
          selectRegionalTiles(this.index, eye, reach, (key) => scale(this.index.tiles.get(key)!)),
        ),
      );
    this.replacement = undefined;
    this.budgetBlocked = false;
  }

  pages?: {
    stage(keys: Set<string>): Promise<void> | undefined;
    has(key: string): boolean;
    settled(): boolean;
  };
  private staging?: {
    source: Promise<void>;
    done: Promise<void>;
    error?: string;
  };
  get pageError() {
    return this.pages?.settled() === false ? this.staging?.error : undefined;
  }
  coverage(wanted: Iterable<string> = this.target) {
    const keys = new Set<string>();
    for (const group of [this.visible, wanted, this.target])
      for (const k of group) if (this.index.tiles.get(k)?.voxels) keys.add(k);
    return keys;
  }
  private ready = (key: string) =>
    this.nodes.get(key)?.mounted?.linking === false &&
    (!this.pages || !this.index.tiles.get(key)?.voxels || this.pages.has(key));

  private error(key: string): number {
    const tile = this.index.tiles.get(key)!;
    if (!tile.wayEdgeErrorBlocks) return 0;
    const known = this.pixels.get(key);
    if (known !== undefined) return known;
    const value =
      tile.wayEdgeErrorBlocks > 0
        ? tile.wayEdgeErrorBlocks * (this.scale?.(tile) ?? Infinity)
        : Infinity;
    const bound = Number.isFinite(value) ? value : Infinity;
    this.pixels.set(key, bound);
    return bound;
  }

  private recovering(): boolean {
    for (const key of this.visible) if (this.error(key) > 1) return true;
    return false;
  }

  private applyPrepared(): void {
    const cover = this.preparation;
    this.preparation = undefined;
    if (
      !cover ||
      this.pages?.settled() === false ||
      ![...cover].every((k) => this.error(k) <= 1 && this.ready(k))
    )
      return;
    this.unseen.clear();
    for (const key of this.visible) if (!cover.has(key)) this.show(key, false);
    for (const key of cover) if (!this.visible.has(key)) this.show(key, true);
  }

  /** How near the finest tile `(x, z)` is to giving way, in blocks of travel. */
  fineSlack(x: number, z: number, eye: readonly [number, number], reach: number): number {
    return regionalFineSlack(this.index, x, z, eye, reach, (key) =>
      this.scale ? this.scale(this.index.tiles.get(key)!) : Infinity,
    );
  }

  retarget(
    eye: readonly [number, number],
    reach: number,
    scale?: (tile: RegionalTileRecord) => number,
    apply = false,
  ): void {
    // Prepare for a doubling of focal length. Statistics always use the actual view.
    this.scale = scale;
    const pixels = (key: string) => scale?.(this.index.tiles.get(key)!) ?? Infinity;
    this.roots = this.clip(selectRegionalTiles(this.index, eye, 0, pixels));
    this.pixels.clear();
    if (apply) this.applyPrepared();
    const recovering = this.recovering();
    if (recovering || (this.replacement && this.error(this.replacement.key) > 1))
      this.replacement = undefined;
    const ahead = this.margin && !recovering && !this.preparation;
    const next = reach
      ? this.clip(
          selectRegionalTiles(this.index, eye, reach, (key) => pixels(key) * (ahead ? 2 : 1)),
        )
      : this.roots;
    this.target = new Set(next);
    this.above = this.ancestorsOf(next);
    if (this.clipped !== this.bounded) this.rebound(next);
  }

  /** Moves the retained cover into or out of the authored rectangle without a gap. */
  private rebound(next: readonly string[]): void {
    this.clipped = this.bounded;
    this.replacement = undefined;
    this.preparation = undefined;
    if (this.bounded) {
      for (const key of [...this.visible, ...this.unseen]) {
        if (
          this.target.has(key) ||
          this.above.has(key) ||
          this.ancestorOf(key, (up) => this.target.has(up))
        )
          continue;
        if (this.visible.has(key)) this.show(key, false);
        this.unseen.delete(key);
      }
    } else {
      // An approaching region can have entered with no horizon at all.
      // Add only branches outside the retained cover, keeping it visible.
      const retained = new Set([...this.visible, ...this.unseen]);
      const parents = this.ancestorsOf(retained);
      for (const key of next)
        if (
          !retained.has(key) &&
          !parents.has(key) &&
          !this.ancestorOf(key, (up) => retained.has(up))
        )
          this.unseen.add(key);
    }
  }

  private ancestorsOf(keys: Iterable<string>) {
    const ancestors = new Set<string>();
    for (const key of keys)
      this.ancestorOf(key, (parent) => {
        if (ancestors.has(parent)) return true;
        ancestors.add(parent);
        return false;
      });
    return ancestors;
  }

  /** Start directly at a valid cover. The collision cells need their finest
   * meshes. Elsewhere the projected edge bound still decides the minimum level. */
  async enter(
    ring: ReadonlySet<string>,
    inView: (tile: RegionalTileRecord) => boolean,
    rank: (tile: RegionalTileRecord) => number,
  ) {
    this.inView = inView;
    const split = this.ancestorsOf(ring);
    const visit = (key: string): string[] => {
      const tile = this.index.tiles.get(key)!;
      if (split.has(key)) return childKeys(tile).flatMap(visit);
      if (ring.has(key) || inView(tile)) return [key];
      this.unseen.add(key);
      return [];
    };
    this.roots = this.roots.flatMap(visit);
    this.target = new Set(this.roots);
    this.above.clear();
    this.entering = ring;
    try {
      while (this.target.size && !this.visible.size && !this.disposed) {
        this.step((tile) =>
          ring.has(regionalTileKey(tile.level, tile.x, tile.z)) ? -1 : rank(tile),
        );
        if (this.visible.size) break;
        const reason =
          this.wanted.find((node) => node.failure)?.failure?.reason ?? this.budgetError;
        if (reason !== null) throw new Error('Regional entry: ' + reason);
        if (this.host.available?.() === false) {
          await this.host.resume?.();
          continue;
        }
        if (this.uploads) continue;
        const work = this.work.size
          ? [...this.work.keys()]
          : [...(this.host.peers ?? [])].flatMap((peer) => [...peer.readsInFlight()]);
        if (!work.length) throw new Error('Incomplete regional entry cover');
        await Promise.race(work);
      }
    } finally {
      this.entering = undefined;
    }
  }

  /** One frame of work. `flush` lifts the upload bounds, for a still picture. */
  step(rank: (tile: RegionalTileRecord) => number, flush = false): void {
    if (this.disposed) return;
    this.rank = rank;
    // A host can move its camera before reads complete. Keep the old cover
    // intact, request the required children first and expose the pending transition.
    this.budgetBlocked = false;
    const keys = this.wants();
    const staging = this.pages?.stage(this.coverage(keys));
    if (staging && staging !== this.staging?.source) {
      const done = staging.catch((error) => {
        if (this.staging?.source === staging) this.staging.error = String(error);
      });
      this.staging = { source: staging, done };
    }
    this.wanted = [...keys]
      .map((key) => this.nodeOf(key))
      .sort(
        (a, b) =>
          this.overdue(b) - this.overdue(a) ||
          rank(a.tile) - rank(b.tile) ||
          (a.key < b.key ? -1 : Number(a.key > b.key)),
      );
    this.forget(keys);
    this.upload(keys, flush && (this.host.peers?.size ?? 1) === 1);
    this.swap();
    if (this.resident > this.capacity) this.trim();
    else this.ask(flush);
  }

  /** Steps until nothing more can happen without time passing or the eye moving. */
  async settle(rank: (tile: RegionalTileRecord) => number, afterSwap?: () => void): Promise<void> {
    for (;;) {
      const before = this.clock;
      this.step(rank, true);
      if (this.disposed) return;
      if (before !== this.clock) afterSwap?.();
      const stage = this.staging;
      if (stage) {
        await stage.done;
        if (this.pageError) return;
        if (this.staging === stage) this.staging = undefined;
        continue;
      }
      if (this.work.size) await Promise.race(this.work.keys());
      else if (this.clock === before) return;
    }
  }

  shown(): readonly RegionalTileRecord[] {
    return [...this.visible].map((key) => this.index.tiles.get(key)!);
  }

  /** The mounted value of a shown tile. */
  mountedOf(key: string): Mounted | undefined {
    return this.visible.has(key) ? this.nodes.get(key)!.mounted!.value : undefined;
  }

  private get hasFailure() {
    return !!this.pageError || this.wanted.some((node) => node.failure);
  }

  readyForView(overLimit = this.recovering(), failed = this.hasFailure): boolean {
    return (
      this.visible.size > 0 &&
      !overLimit &&
      !failed &&
      !this.budgetBlocked &&
      !!this.scale &&
      ![...this.unseen].some((key) => this.inView?.(this.index.tiles.get(key)!))
    );
  }

  stats(): RegionalStreamStats {
    const pageError = this.pageError;
    let [ready, failed] = [0, Number(!!pageError)];
    for (const node of this.nodes.values()) if (node.mounted?.linking === false) ready += 1;
    let lastError = this.budgetError;
    for (const { failure } of this.wanted) {
      if (!failure) continue;
      failed += 1;
      lastError = failure.reason;
    }
    let wayErrorPixels = 0;
    let wayTilesOverLimit = 0;
    for (const key of this.visible) {
      const error = this.error(key);
      wayErrorPixels = Math.max(wayErrorPixels, error);
      if (error > 1) wayTilesOverLimit += 1;
    }
    return {
      shown: this.visible.size,
      wayErrorPixels: this.scale && Number.isFinite(wayErrorPixels) ? wayErrorPixels : null,
      prepared:
        !!this.preparation &&
        this.pages?.settled() !== false &&
        [...this.preparation].every(this.ready),
      budgetBlocked: this.budgetBlocked,
      wayTilesOverLimit,
      readyForView: this.readyForView(!!wayTilesOverLimit, !!failed),
      ready,
      loading: this.work.size + Number(!pageError && this.pages?.settled() === false),
      failed,
      lastError: pageError ?? lastError,
      requestBytes: this.reads().bytes,
      residentLimit: this.capacity,
      residentBytes: this.resident,
      uploads: this.uploads,
      tileRequests: this.tileRequests,
      tileUploadBytes: this.tileUploadBytes,
    };
  }

  /** A stationary spawn can fill the rest of its turn before speculative rooms.
   * Never make room progress depend on unavailable offscreen coverage. */
  fillingView(reach: number) {
    if (this.constrained || this.budgetBlocked || this.hasFailure) return false;
    for (const key of this.unseen) if (this.rank(this.index.tiles.get(key)!) <= reach) return true;
    return false;
  }

  refreshBudget(): void {
    this.constrained = false;
    this.margin = true;
    this.budgetBlocked = false;
    this.trim();
  }

  private trim(): void {
    const limit = this.capacity;
    if (this.resident <= limit) return;
    if (this.replacement && !this.ready(this.replacement.key)) this.replacement = undefined;
    for (const node of this.nodes.values()) {
      if (node.key !== this.replacement?.key && this.spare(node, true)) this.drop(node);
      if (this.resident <= limit) return;
    }
    this.budgetBlocked = true;
    this.reclaim();
  }

  /** Only the mandatory cover must stay mounted through every swap. */
  roomBytes(): number {
    return (
      this.capacity * REFINE_SHARE -
      this.roots.reduce((sum, key) => {
        const node = this.nodes.get(key);
        return node?.mounted && !this.offscreenRoot(node) ? sum + node.mounted.bytes : sum;
      }, 0)
    );
  }

  /** Hold the new models together, or wait for a complete covering swap. */
  hold(bytes: number): boolean | 'pending' {
    let over = this.resident + bytes - this.capacity * REFINE_SHARE;
    if (bytes && over > 0) {
      const spares = [...this.nodes.values()]
        .filter((node) => this.spare(node, true) && node.key !== this.replacement?.key)
        .sort((a, b) => this.rank(b.tile) - this.rank(a.tile) || a.mounted!.used - b.mounted!.used);
      if (spares.reduce((sum, node) => sum + node.mounted!.bytes, 0) < over) {
        this.reclaim('room');
        return this.replacement ? 'pending' : false;
      }
      for (const node of spares) {
        over -= node.mounted!.bytes;
        this.drop(node);
        if (!this.wanted.includes(node)) this.nodes.delete(node.key);
        if (over <= 0) break;
      }
    }
    // A smaller or withdrawn reservation no longer needs its swap.
    if (this.replacement?.room) this.replacement = undefined;
    this.resident += bytes;
    return true;
  }

  /** Gives back what `hold` took. */
  free(bytes: number): void {
    this.resident -= bytes;
  }

  /** View-only roots can return to unseen. Collision and swap cover stay pinned. */
  private offscreenRoot({ key, mounted, tile }: RegionalNode<Loaded, Mounted>): boolean {
    return !!mounted?.viewOnly && !this.preparation?.has(key) && !this.inView?.(tile);
  }

  private spare(node: RegionalNode<Loaded, Mounted>, required = false): boolean {
    const { key, mounted } = node;
    if (required && this.offscreenRoot(node) && this.roots.includes(key)) return true;
    return (
      Boolean(mounted) &&
      !this.visible.has(key) &&
      !this.preparation?.has(key) &&
      !this.roots.includes(key)
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.host.peers?.delete(this);
    this.visible.clear();
    for (const node of this.nodes.values()) this.drop(node);
    this.nodes.clear();
    this.wanted = [];
  }

  private nodeOf(key: string): RegionalNode<Loaded, Mounted> {
    let node = this.nodes.get(key);
    if (!node) {
      node = new RegionalNode<Loaded, Mounted>(key, this.index.tiles.get(key)!);
      this.nodes.set(key, node);
    }
    return node;
  }

  /** The nearest tile above `key` that `is` accepts. */
  private ancestorOf(key: string, is: (key: string) => boolean): string | undefined {
    const { header, tiles } = this.index;
    for (let tile = tiles.get(key)!; tile.level < header.rootLevel; tile = tiles.get(key)!) {
      key = parentKey(tile);
      if (is(key)) return key;
    }
    return undefined;
  }

  /** All siblings are needed at once; the closest sets their priority. */
  private groupRank(tile: RegionalTileRecord): number {
    const parent = this.index.tiles.get(parentKey(tile))!;
    return Math.min(...childKeys(parent).map((key) => this.rank(this.index.tiles.get(key)!)));
  }

  private eligible(node?: RegionalNode<Loaded, Mounted>): boolean {
    return !node?.failure || this.now() >= node.failure.retryAt;
  }

  /** A downgrade can exhaust even the reserve. Only an already drawable ancestor
   * can then cover the group, and intermediate levels may have been evicted. */
  private coverFor(key: string, refining?: string): string | undefined {
    if (this.resident > this.capacity)
      return this.ancestorOf(key, (up) => this.ready(up) && this.error(up) <= 1);
    const tile = this.index.tiles.get(key)!;
    if (tile.level === this.index.header.rootLevel) return;
    const parent = parentKey(tile);
    if (this.error(parent) > 1 || !this.eligible(this.nodes.get(parent))) return;
    const children = childKeys(this.index.tiles.get(parent)!);
    if (children[0] !== key || !children.every((child) => this.visible.has(child))) return;
    // Removing the parent being refined would cancel this swap and request its cover again.
    if (!refining || !children.includes(refining)) return parent;
  }

  /** Exchange the farthest complete group for its cover. */
  private reclaim(reason?: RegionalTileRecord | 'room'): void {
    if (this.replacement || this.preparation || this.recovering()) return;
    const refinement = reason === 'room' ? undefined : reason;
    let distance = refinement ? this.groupRank(refinement) : -Infinity;
    const cover = refinement && parentKey(refinement);
    for (const key of this.visible) {
      const parent = this.coverFor(key, cover);
      if (!parent) continue;
      const away = this.groupRank(this.index.tiles.get(key)!);
      if (away <= distance) continue;
      distance = away;
      this.replacement = { key: parent, room: reason === 'room' };
    }
    if (this.replacement) this.clock += 1;
  }

  /** Skip intermediate levels which the new projection cannot show. */
  private refinement(key: string): string[] {
    return this.clip(childKeys(this.index.tiles.get(key)!)).flatMap((child) =>
      this.error(child) > 1 ? this.refinement(child) : [child],
    );
  }

  /** The tiles whose readiness allows the next swap. */
  private wants(): Set<string> {
    if (this.visible.size === 0) return new Set(this.roots);
    const recovering = this.recovering();
    if (this.preparation && !recovering) return new Set(this.preparation);
    const keys = new Set<string>();
    for (const key of this.unseen) {
      if (this.constrained && !this.inView?.(this.index.tiles.get(key)!)) continue;
      if (this.error(key) > 1) {
        this.unseen.delete(key);
        for (const child of this.refinement(key)) this.unseen.add(child);
      } else keys.add(key);
    }
    for (const key of this.visible) {
      if (recovering && this.error(key) <= 1) continue;
      if (recovering || this.above.has(key)) {
        for (const child of this.refinement(key)) keys.add(child);
      } else if (!this.target.has(key)) {
        keys.add(this.ancestorOf(key, (up) => this.target.has(up))!);
      }
    }
    if (this.replacement) keys.add(this.replacement.key);
    return keys;
  }

  private show(key: string, visible: boolean): void {
    const node = this.nodes.get(key)!;
    const mounted = node.mounted!;
    mounted.used = ++this.clock;
    this.host.show(mounted.value, visible);
    if (visible) this.visible.add(key);
    else this.visible.delete(key);
  }

  private swap(): void {
    if (this.visible.size === 0) {
      if (!this.roots.every(this.ready)) return;
      if (!this.entering) this.unseen.clear();
      for (const key of this.roots) this.show(key, true);
      return;
    }
    const recovering = this.recovering();
    if (this.preparation && !recovering) return;
    if (this.replacement) return this.coarsen(this.replacement.key);
    for (const key of this.unseen)
      if (this.ready(key)) {
        this.unseen.delete(key);
        this.show(key, true);
      }
    for (const key of [...this.visible]) {
      if (!this.visible.has(key) || (recovering && this.error(key) <= 1)) continue;
      if (recovering || this.above.has(key)) this.refine(key);
      else if (!this.target.has(key)) {
        const to = this.ancestorOf(key, (up) => this.target.has(up))!;
        this.coarsen(to);
      }
    }
  }

  private refine(key: string): void {
    const children = this.refinement(key);
    if (!children.every(this.ready)) return;
    this.show(key, false);
    for (const child of children) this.show(child, true);
  }

  private coarsen(to: string): void {
    if (!this.ready(to)) return;
    for (const key of this.unseen)
      if (this.ancestorOf(key, (up) => up === to)) this.unseen.delete(key);
    for (const old of [...this.visible]) {
      if (!this.ancestorOf(old, (up) => up === to)) continue;
      this.show(old, false);
      if (to === this.replacement?.key) this.drop(this.nodes.get(old)!);
    }
    this.show(to, true);
    this.replacement = undefined;
  }

  private drop(node: RegionalNode<Loaded, Mounted>): void {
    if (this.visible.has(node.key)) {
      this.show(node.key, false);
      this.unseen.add(node.key);
      this.constrained = true;
    }
    const { phase } = node;
    if ('age' in phase) return;
    phase.abort.abort();
    if ('value' in phase) {
      this.host.release(phase.value);
      this.resident -= phase.bytes;
    }
    node.phase = { age: 0, failure: node.failure };
  }

  /** Drops the requests and loads of tiles that are no longer wanted. */
  private forget(keys: ReadonlySet<string>): void {
    for (const node of this.nodes.values()) {
      if (keys.has(node.key) || node.mounted?.linking === false) continue;
      this.drop(node);
      if (!node.failure) this.nodes.delete(node.key);
    }
  }

  /**
   * The wanted tiles as they take memory. Those that coarsen come first, as they free it; then the
   * children of one tile stay together, so a tight budget completes one swap after another instead
   * of holding parts of many. Children of which one failed cannot swap and come last, so they give
   * their room up.
   */
  private uploadOrder() {
    const ordinary = !this.preparation && !this.recovering();
    const groups = new Map<string, { refines: boolean; blocked: boolean; nearest: number }>();
    const order = this.wanted.map((node, nearest) => {
      const parent = this.ancestorOf(node.key, (up) => this.visible.has(up));
      const key =
        parent ?? (node.tile.level < this.index.header.rootLevel ? parentKey(node.tile) : '');
      let group = groups.get(key);
      if (!group) {
        group = { refines: ordinary && parent !== undefined, blocked: false, nearest };
        groups.set(key, group);
      }
      if (node.failure) group.blocked = true;
      return { node, group };
    });
    return order.sort(
      ({ group: a }, { group: b }) =>
        Number(a.refines) - Number(b.refines) ||
        Number(a.blocked) - Number(b.blocked) ||
        a.nearest - b.nearest,
    );
  }

  /** Mounts the loaded tiles as far as the bounds of one step and the memory allow. */
  private upload(keys: ReadonlySet<string>, flush: boolean): void {
    let bytes = 0;
    this.uploads = 0;
    const order = this.uploadOrder();
    let refining: (typeof order)[number]['group'] | undefined;
    for (const [at, { node, group }] of order.entries()) {
      if (this.replacement && node.key !== this.replacement.key) continue;
      // Rank newly exposed children before spending bytes on another refinement.
      if (group.refines) {
        refining ??= group;
        if (refining !== group) break;
      }
      if (!('loaded' in node.phase)) continue;
      if (!flush && this.uploads && this.prefetch(node)) break;
      const full = this.uploads >= this.budget.uploads || bytes >= this.budget.uploadBytes;
      if (!flush && (full || this.host.available?.() === false)) break;
      const mounted = this.mount(node, node.phase, group.refines, (required) =>
        this.evict(keys, order, at, required),
      );
      if (mounted === null) break;
      bytes += mounted;
      this.tileUploadBytes += mounted;
      this.uploads += 1;
    }
  }

  /**
   * Releases one hidden tile: the unwanted one shown least recently, else the last of the wanted
   * ones `behind` the tile that needs the room. False when there is none.
   */
  private evict(
    keep: ReadonlySet<string>,
    order: readonly { node: RegionalNode<Loaded, Mounted> }[],
    start: number,
    required: boolean,
  ): boolean {
    let victim: RegionalNode<Loaded, Mounted> | undefined;
    for (const node of this.nodes.values()) {
      if (keep.has(node.key) || !this.spare(node, required)) continue;
      if (!victim || node.mounted!.used < victim.mounted!.used) victim = node;
    }
    for (let i = order.length - 1; !victim && i > start; i--) {
      const { node } = order[i]!;
      if (this.spare(node)) victim = node;
    }
    if (!victim) return false;
    this.drop(victim);
    // A wanted tile keeps its node, which asks for it again.
    if (!keep.has(victim.key)) this.nodes.delete(victim.key);
    return true;
  }

  /** The bytes the tile now holds; null when no other tile can give up the room for it. */
  private mount(
    node: RegionalNode<Loaded, Mounted>,
    load: { abort: AbortController; loaded: Loaded },
    refines: boolean,
    evict: (required: boolean) => boolean,
  ): number | null {
    const { loaded, abort } = load;
    const bytes = this.host.residentBytes(loaded);
    const prefetch = this.prefetch(node);
    const limit = this.capacity * (refines || prefetch ? REFINE_SHARE : 1);
    while (this.resident + bytes > limit) {
      if (evict(!prefetch && !refines)) continue;
      // Stop speculative reads under pressure. A shown group can only yield
      // through a drawable parent, even when the current camera faces away.
      if (prefetch) {
        this.constrained = true;
        this.clock++;
        return null;
      }
      if (this.unseen.has(node.key)) {
        this.reclaim();
        if (this.replacement) return null;
      }
      if (refines && this.margin && this.scale) {
        this.margin = false;
        this.clock += 1;
      } else if (refines) this.reclaim(node.tile);
      else this.budgetBlocked = true;
      return null;
    }
    let mounted = this.host.mount(node.tile, loaded);
    while (mounted === null) {
      if (!evict(!prefetch && !refines)) return null;
      mounted = this.host.mount(node.tile, loaded);
    }
    node.phase = {
      abort,
      used: this.clock + 1,
      value: mounted,
      bytes,
      viewOnly:
        this.unseen.has(node.key) || (!!this.entering?.size && !this.entering.has(node.key)),
      linking: false,
    };
    this.link(node);
    this.clock++;
    this.resident += bytes;
    return bytes;
  }

  /** Holds a mounted tile back from the swaps until the host can draw it at once. */
  private link(node: RegionalNode<Loaded, Mounted>): void {
    const mounted = node.mounted!;
    const current = () => node.mounted === mounted;
    const linked = this.host.linked?.(current, mounted.value, mounted.abort.signal);
    if (!linked) return;
    mounted.linking = true;
    this.carry(
      linked.then(
        () => {
          mounted.linking = false;
        },
        (error: unknown) => {
          if (current()) this.fail(node, error);
        },
      ),
    );
  }

  /** Count admission opportunities, independent of refresh rate. */
  private overdue(node: RegionalNode<Loaded, Mounted>) {
    const { phase } = node;
    return 'age' in phase && phase.age >= this.budget.requests * 2 ? phase.age : 0;
  }

  private prefetch(node: RegionalNode<Loaded, Mounted>) {
    return this.visible.size > 0 && this.unseen.has(node.key) && !this.inView?.(node.tile);
  }

  /** Starts the reads that the bounds allow: the most wanted tiles first, then what waits. */
  private ask(flush: boolean): void {
    const active = this.reads();
    if (this.host.peers)
      for (const peer of this.host.peers)
        if (peer !== this) {
          const usage = peer.usage();
          active.count += usage.count;
          active.bytes += usage.bytes;
        }
    let { count, bytes } = active;
    const admit = (size: number) => {
      if (count < this.budget.requests && (!count || bytes + size <= this.budget.requestBytes)) {
        count++;
        bytes += size;
        return true;
      }
      return false;
    };
    for (const node of this.wanted) {
      if (!('age' in node.phase) || !this.eligible(node)) continue;
      const size = this.host.requestBytes(node.tile);
      // Model reads can initiate GPU work before mount. Keep speculative
      // admission at the publication rate, leaving the other lanes for the view.
      const admitted = count - active.count;
      if ((!flush && admitted && this.prefetch(node)) || !admit(size)) {
        node.phase.age += admitted;
        continue;
      }
      this.tileRequests++;
      this.request(node, size);
    }
    if (this.entering) return;
    for (let read = this.host.behind?.(); read && admit(read.bytes);) {
      this.carry(read.start(), read.bytes);
      read = this.host.behind?.();
    }
  }

  readsInFlight() {
    return this.work.keys();
  }
  usage() {
    return { resident: this.resident, ...this.reads() };
  }
  private get capacity() {
    let available = this.budget.residentBytes;
    if (this.host.peers)
      for (const peer of this.host.peers) if (peer !== this) available -= peer.usage().resident;
    return Math.max(0, available);
  }
  private reads() {
    let count = 0;
    let bytes = 0;
    for (const size of this.work.values()) {
      if (size === undefined) continue;
      count++;
      bytes += size;
    }
    return { count, bytes };
  }

  private carry(work: Promise<void>, bytes?: number): void {
    const task = work.finally(() => {
      this.work.delete(task);
    });
    this.work.set(task, bytes);
  }

  private request(node: RegionalNode<Loaded, Mounted>, bytes: number): void {
    const abort = new AbortController();
    const loading = { abort, failure: node.failure };
    node.phase = loading;
    const current = () => !this.disposed && node.phase === loading;
    const load = this.host.load(node.tile, abort.signal).then(
      (value) => {
        if (current()) node.phase = { abort, loaded: value };
      },
      (error: unknown) => {
        if (current()) this.fail(node, error);
      },
    );
    this.carry(load, bytes);
  }

  private fail(node: RegionalNode<Loaded, Mounted>, error: unknown): void {
    this.drop(node);
    const attempts = (node.failure?.attempts ?? 0) + 1;
    const retryAt =
      error instanceof RegionalLinkError
        ? Infinity
        : this.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (attempts - 1));
    const reason = error instanceof Error ? error.message : String(error);
    // Cancel this attempt here. The failure record survives while a retry is in flight.
    if (this.replacement?.key === node.key) this.replacement = undefined;
    node.phase = { age: 0, failure: { attempts, retryAt, reason } };
    this.host.failed?.(node.tile, reason);
  }
}

export const createRegionalStream = <Loaded, Mounted>(
  index: RegionalIndex,
  host: RegionalHost<Loaded, Mounted>,
  budget: RegionalBudget,
  now: () => number = () => Date.now(),
) => new RegionalStream(index, host, budget, now);
