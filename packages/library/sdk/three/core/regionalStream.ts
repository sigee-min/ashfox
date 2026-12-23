/**
 * Decides which tiles of a regional world are loaded, drawn and dropped.
 *
 * Owner: three/core. What a tile is made of belongs to the host.
 * Guarantees:
 * - What is shown covers every root exactly once, after every step. A tile gives way to its
 *   children, or tiles to their ancestor, only when all that replaces them is ready, in one step.
 * - A request that is no longer wanted is aborted and its late result is dropped.
 * - A failed tile stays visible through what covers it and is tried again, later each time.
 * - Requests, bytes in flight, uploads per step and resident bytes are bounded.
 */
import {
  regionalTileKey,
  selectRegionalTiles,
  type RegionalIndex,
  type RegionalTileRecord,
} from '../../spec/regionalIndex';

export interface RegionalHost<Loaded, Mounted> {
  /** Bytes that loading the tile fetches. */
  readonly requestBytes: (tile: RegionalTileRecord) => number;
  readonly load: (tile: RegionalTileRecord, signal: AbortSignal) => Promise<Loaded>;
  /** Bytes the tile will hold once mounted. */
  readonly residentBytes: (loaded: Loaded) => number;
  /** Puts a loaded tile on the GPU, hidden. `null`: no room until something is released. */
  readonly mount: (tile: RegionalTileRecord, loaded: Loaded) => Mounted | null;
  readonly show: (mounted: Mounted, shown: boolean) => void;
  readonly release: (mounted: Mounted) => void;
}

export interface RegionalBudget {
  readonly requests: number;
  readonly requestBytes: number;
  /** Tiles mounted in one step, and their bytes. */
  readonly uploads: number;
  readonly uploadBytes: number;
  /** A refinement leaves a quarter of it free, so that moving away never runs out of room. */
  readonly residentBytes: number;
}

export interface RegionalStreamStats {
  readonly shown: number;
  readonly ready: number;
  readonly loading: number;
  /** Wanted tiles whose last load failed. */
  readonly failed: number;
  readonly lastError: string | null;
  readonly requestBytes: number;
  readonly residentBytes: number;
  /** Tiles mounted by the last step. */
  readonly uploads: number;
}

interface Node<Loaded, Mounted> {
  readonly key: string;
  readonly tile: RegionalTileRecord;
  abort?: AbortController;
  loaded?: { readonly value: Loaded };
  mounted?: { readonly value: Mounted; readonly bytes: number };
  failures: number;
  retryAt: number;
  used: number;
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

export const createRegionalStream = <Loaded, Mounted>(
  index: RegionalIndex,
  host: RegionalHost<Loaded, Mounted>,
  budget: RegionalBudget,
  now: () => number = () => Date.now(),
) => {
  const { header, tiles } = index;
  const roots = header.roots.map(([x, z]) => regionalTileKey(header.rootLevel, x, z));
  const nodes = new Map<string, Node<Loaded, Mounted>>();
  const shown = new Set<string>();
  const pending = new Set<Promise<void>>();
  let target = new Set(roots);
  /** Keys of every tile with a target below it. */
  let above = new Set<string>();
  let wanted: Node<Loaded, Mounted>[] = [];
  let [clock, inBytes, resident, uploads] = [0, 0, 0, 0];
  let lastError: string | null = null;
  let disposed = false;

  const nodeOf = (key: string): Node<Loaded, Mounted> => {
    let node = nodes.get(key);
    if (!node) {
      node = { key, tile: tiles.get(key)!, failures: 0, retryAt: 0, used: 0 };
      nodes.set(key, node);
    }
    return node;
  };

  /** The nearest tile above `key` that `is` accepts. */
  const ancestorOf = (key: string, is: (key: string) => boolean): string | undefined => {
    for (let tile = tiles.get(key)!; tile.level < header.rootLevel; tile = tiles.get(key)!) {
      key = parentKey(tile);
      if (is(key)) return key;
    }
    return undefined;
  };

  const retarget = (eye: readonly [number, number], reach: number): void => {
    const next = selectRegionalTiles(index, eye, reach);
    target = new Set(next);
    above = new Set();
    for (const key of next) {
      ancestorOf(key, (up) => (above.add(up), false));
    }
  };

  /** The tiles whose readiness allows the next swap. */
  const wants = (): Set<string> => {
    if (shown.size === 0) return new Set(roots);
    const keys = new Set<string>();
    for (const key of shown) {
      if (above.has(key)) for (const child of childKeys(tiles.get(key)!)) keys.add(child);
      else if (!target.has(key)) keys.add(ancestorOf(key, (up) => target.has(up))!);
    }
    return keys;
  };

  const show = (key: string, visible: boolean): void => {
    const node = nodes.get(key)!;
    node.used = ++clock;
    host.show(node.mounted!.value, visible);
    if (visible) shown.add(key);
    else shown.delete(key);
  };

  const swap = (): void => {
    const ready = (key: string) => Boolean(nodes.get(key)?.mounted);
    if (shown.size === 0) {
      if (roots.every(ready)) for (const key of roots) show(key, true);
      return;
    }
    for (const key of [...shown]) {
      if (!shown.has(key)) continue;
      if (above.has(key)) {
        const children = childKeys(tiles.get(key)!);
        if (!children.every(ready)) continue;
        show(key, false);
        for (const child of children) show(child, true);
      } else if (!target.has(key)) {
        const to = ancestorOf(key, (up) => target.has(up))!;
        if (!ready(to)) continue;
        for (const old of [...shown]) if (ancestorOf(old, (up) => up === to)) show(old, false);
        show(to, true);
      }
    }
  };

  const drop = (node: Node<Loaded, Mounted>): void => {
    node.abort?.abort();
    node.abort = undefined;
    node.loaded = undefined;
    if (node.mounted) {
      host.release(node.mounted.value);
      resident -= node.mounted.bytes;
      node.mounted = undefined;
    }
  };

  /** Releases the hidden tile that was shown least recently; false when there is none. */
  const evict = (keep: ReadonlySet<string>): boolean => {
    let victim: Node<Loaded, Mounted> | undefined;
    for (const node of nodes.values()) {
      if (!node.mounted || shown.has(node.key) || keep.has(node.key)) continue;
      if (node.tile.level === header.rootLevel) continue;
      if (!victim || node.used < victim.used) victim = node;
    }
    if (!victim) return false;
    drop(victim);
    nodes.delete(victim.key);
    return true;
  };

  const mount = (node: Node<Loaded, Mounted>, keep: ReadonlySet<string>): number => {
    const loaded = node.loaded!.value;
    const bytes = host.residentBytes(loaded);
    const refines = shown.size > 0 && ancestorOf(node.key, (up) => shown.has(up)) !== undefined;
    const limit = budget.residentBytes * (refines ? REFINE_SHARE : 1);
    while (resident + bytes > limit) if (!evict(keep)) return 0;
    let mounted = host.mount(node.tile, loaded);
    while (mounted === null) {
      if (!evict(keep)) return 0;
      mounted = host.mount(node.tile, loaded);
    }
    node.loaded = undefined;
    node.mounted = { value: mounted, bytes };
    node.used = ++clock;
    resident += bytes;
    return bytes;
  };

  const request = (node: Node<Loaded, Mounted>, bytes: number): void => {
    const abort = new AbortController();
    node.abort = abort;
    inBytes += bytes;
    const current = () => !disposed && node.abort === abort;
    const task = host
      .load(node.tile, abort.signal)
      .then(
        (value) => {
          if (!current()) return;
          node.loaded = { value };
          node.failures = 0;
          node.abort = undefined;
        },
        (error: unknown) => {
          if (!current()) return;
          node.abort = undefined;
          node.failures += 1;
          node.retryAt = now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** (node.failures - 1));
          lastError = error instanceof Error ? error.message : String(error);
        },
      )
      .finally(() => {
        inBytes -= bytes;
        pending.delete(task);
      });
    pending.add(task);
  };

  /** One frame of work. `flush` lifts the upload bounds, for a still picture. */
  const step = (rank: (tile: RegionalTileRecord) => number, flush = false): void => {
    if (disposed) return;
    const keys = wants();
    wanted = [...keys].map(nodeOf).sort((a, b) => rank(a.tile) - rank(b.tile));
    for (const node of nodes.values()) {
      if (keys.has(node.key) || node.mounted) continue;
      drop(node);
      if (node.failures === 0) nodes.delete(node.key);
    }
    let bytes = 0;
    uploads = 0;
    for (const node of wanted) {
      if (!node.loaded) continue;
      if (!flush && (uploads >= budget.uploads || bytes >= budget.uploadBytes)) break;
      const mounted = mount(node, keys);
      bytes += mounted;
      if (mounted > 0) uploads += 1;
    }
    swap();
    for (const node of wanted) {
      if (node.abort || node.loaded || node.mounted || now() < node.retryAt) continue;
      const size = host.requestBytes(node.tile);
      if (pending.size >= budget.requests) break;
      if (pending.size > 0 && inBytes + size > budget.requestBytes) break;
      request(node, size);
    }
  };

  /** Steps until nothing more can happen without time passing or the eye moving. */
  const settle = async (rank: (tile: RegionalTileRecord) => number): Promise<void> => {
    for (;;) {
      const before = clock;
      step(rank, true);
      if (disposed) return;
      if (pending.size > 0) await Promise.race(pending);
      else if (clock === before) return;
    }
  };

  return {
    retarget,
    step,
    settle,
    shown: (): readonly RegionalTileRecord[] => [...shown].map((key) => tiles.get(key)!),
    /** The mounted value of a shown tile. */
    mountedOf: (key: string): Mounted | undefined =>
      shown.has(key) ? nodes.get(key)!.mounted!.value : undefined,
    stats: (): RegionalStreamStats => {
      let [ready, failed] = [0, 0];
      for (const node of nodes.values()) if (node.mounted) ready += 1;
      for (const node of wanted) if (node.failures > 0 && !node.mounted) failed += 1;
      return {
        shown: shown.size,
        ready,
        loading: pending.size,
        failed,
        lastError,
        requestBytes: inBytes,
        residentBytes: resident,
        uploads,
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      shown.clear();
      for (const node of nodes.values()) drop(node);
      nodes.clear();
      wanted = [];
    },
  };
};
