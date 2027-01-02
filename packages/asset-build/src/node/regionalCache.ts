/** Verified results of regional encoders. Only immutable work crosses generations. */
import { deserialize, serialize, Serializer } from 'node:v8';
import {
  contextReach,
  leafReach,
  type BuiltTile,
  type KeptLeaf,
  type RegionalContext,
  type RegionalPlan,
  type RegionalPool,
} from '@ashfox/engine-core/exports/regional';
import type { DiskCacheContext } from '../bundle/contract';
import { digest } from '../shared/digest';
import { readCacheBinary, writeCacheBinary } from './diskCache';

/** V8 may encode equal arrays differently after warmup. Hash their values and
 * the exact bytes of typed views, independently of backing allocation. The entries
 * of a map or set are hashed one by one: together they outgrow the longest string. */
const regionalDigest = (value: unknown): string =>
  digest(
    JSON.stringify(value, (_, item: unknown) => {
      if (typeof item === 'bigint') return ['BigInt', String(item)];
      if (ArrayBuffer.isView(item)) {
        const bytes = new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
        return [item.constructor.name, digest(bytes)];
      }
      if (item instanceof Map || item instanceof Set)
        return [item.constructor.name, ...Array.from(item, regionalDigest)];
      // Emitter ownership and geometry provenance can be symbol properties.
      if (item && typeof item === 'object') {
        const keys = Object.getOwnPropertySymbols(item);
        if (keys.length)
          return [Object.entries(item), keys.map((k) => [String(k), Reflect.get(item, k)])];
      }
      return item;
    }),
  );

const counter = () => ({ hits: 0, misses: 0, rebuiltBytes: 0, elapsedMs: 0 });
export const regionalCounters = () => ({
  structure: counter(),
  tile: counter(),
  archetype: counter(),
  layer: counter(),
});

/** Every array with a buffer of its own, so that a kept grid does not hold its whole entry. */
const apart = (value: unknown): Buffer => {
  const writer = new Serializer();
  writer.writeHeader();
  writer.writeValue(value);
  return writer.releaseBuffer();
};

export const regionalCache = (disk: DiskCacheContext, signal?: AbortSignal) => {
  const stats = regionalCounters();
  type Kind = keyof typeof stats;
  const keyOf = (kind: Kind, inputs: unknown) =>
    'regional-' + kind + '-' + regionalDigest([disk.fingerprint, inputs]);
  /** A kept result and the digest of its bytes; a damaged entry is not one. */
  const recall = <T>(kind: Kind, inputs: unknown) => {
    signal?.throwIfAborted();
    if (!disk.enabled) return undefined;
    const started = performance.now();
    const key = keyOf(kind, inputs);
    let bytesDigest = '';
    const kept = readCacheBinary(disk, key, (meta, layout): meta is string => {
      if (layout.count !== 1) return false;
      bytesDigest = digest(layout.readBlobs()[0]!.bytes);
      return meta === digest(key + bytesDigest);
    });
    const found = kept && {
      value: deserialize(kept.blobs[0]!.bytes) as T,
      digest: bytesDigest,
    };
    if (found) stats[kind].hits++;
    stats[kind].elapsedMs += performance.now() - started;
    return found ?? undefined;
  };
  /** Counts a built result, keeps it and says the digest of its bytes. */
  const keep = <T>(
    kind: Kind,
    inputs: unknown,
    value: T,
    size: number,
    pack: (value: T) => Buffer = serialize,
  ): string | undefined => {
    signal?.throwIfAborted();
    stats[kind].misses++;
    stats[kind].rebuiltBytes += size;
    if (!disk.enabled) return undefined;
    const key = keyOf(kind, inputs);
    const bytes = pack(value);
    const bytesDigest = digest(bytes);
    writeCacheBinary(disk, key, digest(key + bytesDigest), [bytes]);
    return bytesDigest;
  };
  const reuse = async <T>(
    kind: Kind,
    inputs: unknown,
    build: () => Promise<T>,
    size: (value: T) => number,
  ): Promise<T> => {
    const kept = recall<T>(kind, inputs);
    if (kept) return kept.value;
    const started = performance.now();
    try {
      const value = await build();
      keep(kind, inputs, value, size(value));
      return value;
    } finally {
      stats[kind].elapsedMs += performance.now() - started;
    }
  };
  /** A compiled structure; a fresh one is read back, so that both runs see the same value. */
  const solved = <T>(inputs: () => unknown, compile: () => T): T => {
    if (!disk.enabled) return compile();
    const named = inputs();
    const kept = recall<T>('structure', named);
    if (kept) return kept.value;
    const started = performance.now();
    let bytes: Buffer | undefined;
    const value = compile();
    keep('structure', named, value, 0, (fresh) => (bytes = apart(fresh)));
    stats.structure.elapsedMs += performance.now() - started;
    return deserialize(bytes!) as T;
  };
  // A disabled cache still counts what it builds, and names nothing.
  const identify = disk.enabled ? regionalDigest : () => '';
  return { stats, reuse, recall, keep, solved, identify };
};

export type RegionalCache = ReturnType<typeof regionalCache>;

const sizeOf = (tile: BuiltTile) =>
  tile.glb.length +
  (tile.voxels?.slices.reduce((n, s) => n + s.length, 0) ?? 0) +
  tile.sidecars.reduce((n, s) => n + s.bytes.length, 0);

/** Memoizes a digest by name; without a cache nothing asks. */
const once = (identify: (value: unknown) => string) => {
  const known = new Map<string, string>();
  return (name: string, read: () => unknown) => {
    let found = known.get(name);
    if (found === undefined) known.set(name, (found = identify(read())));
    return found;
  };
};

/** A finest tile is named before it is cut, by what it reads of the plan and the files. A parent
 * is named by what its children are, including a seam change that reduces to the same columns. */
export const cachedTiles = (
  { recall, keep, identify }: RegionalCache,
  context: RegionalContext,
  plan: RegionalPlan,
  pool: RegionalPool,
): RegionalPool => {
  const files = contextReach(context);
  const reach = leafReach(plan);
  const common = identify(files.everywhere);
  const planned = identify(reach.everywhere);
  const part = once(identify);
  const shape = once(identify);
  const identities = new WeakMap<object, string>();
  const leafKey = (tx: number, tz: number) => [
    common,
    planned,
    tx,
    tz,
    reach.partsOf(tx, tz).map(({ name, read }) => part(name, read)),
    [...reach.packsOf(tx, tz), ...files.anywhere].map((id) =>
      shape(id, () => files.shapeOf(id) ?? null),
    ),
  ];
  const named = (tile: BuiltTile, id: string | undefined) => {
    if (id) identities.set(tile.columns, id);
  };
  return {
    ...pool,
    recall: (tx, tz) => {
      const found = recall<KeptLeaf>('tile', leafKey(tx, tz));
      if (!found) return undefined;
      named(found.value.built, found.digest);
      return found.value;
    },
    run: async (job, owns) => {
      const key =
        job.kind === 'leaf'
          ? leafKey(job.input.tx, job.input.tz)
          : [
              common,
              job.level,
              job.x,
              job.z,
              job.rim,
              job.children.map((child) => identities.get(child.columns) ?? child),
            ];
      if (job.kind === 'parent') {
        const found = recall<BuiltTile>('tile', key);
        if (found) {
          named(found.value, found.digest);
          return found.value;
        }
      }
      const built = await pool.run(job);
      const value = job.kind === 'leaf' ? { built, ...owns! } : built;
      named(built, keep('tile', key, value, sizeOf(built)));
      return built;
    },
  };
};
