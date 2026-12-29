/** Verified results of regional encoders. Only immutable work crosses generations. */
import { deserialize, serialize } from 'node:v8';
import type { RegionalContext, RegionalPool } from '@ashfox/engine-core/exports/regional';
import type { DiskCacheContext } from '../bundle/contract';
import { digest } from '../shared/digest';
import { readCacheBinary, writeCacheBinary } from './diskCache';

/** V8 may encode equal arrays differently after warmup. Hash their values and
 * the exact bytes of typed views, independently of backing allocation. */
const regionalDigest = (value: unknown) =>
  digest(
    JSON.stringify(value, (_, item: unknown) => {
      if (ArrayBuffer.isView(item)) {
        const bytes = new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
        return [item.constructor.name, digest(bytes)];
      }
      if (item instanceof Map || item instanceof Set) return [item.constructor.name, ...item];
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
export const regionalCounters = () => ({ tile: counter(), archetype: counter(), layer: counter() });

export const regionalCache = (disk: DiskCacheContext, signal?: AbortSignal) => {
  const stats = regionalCounters();
  const reuse = async <T>(
    kind: keyof typeof stats,
    inputs: unknown,
    build: () => Promise<T>,
    size: (value: T) => number,
  ): Promise<T> => {
    signal?.throwIfAborted();
    const started = performance.now();
    const count = stats[kind];
    const key =
      disk.enabled && 'regional-' + kind + '-' + regionalDigest([disk.fingerprint, inputs]);
    const kept =
      key &&
      readCacheBinary(
        disk,
        key,
        (meta, layout): meta is string =>
          layout.count === 1 && meta === digest(key + digest(layout.readBlobs()[0]!.bytes)),
      );
    try {
      if (kept) {
        const value: T = deserialize(kept.blobs[0]!.bytes);
        count.hits++;
        return value;
      }
      const value = await build();
      signal?.throwIfAborted();
      count.misses++;
      count.rebuiltBytes += size(value);
      if (key) {
        const bytes = serialize(value);
        writeCacheBinary(disk, key, digest(key + digest(bytes)), [bytes]);
      }
      return value;
    } finally {
      count.elapsedMs += performance.now() - started;
    }
  };
  return { stats, reuse, identify: disk.enabled ? regionalDigest : undefined };
};

export type RegionalCache = ReturnType<typeof regionalCache>;

/** A leaf already carries its halo. Parents inherit the identities of their children,
 * including a seam change that reduces to the same coarse columns. */
export const cachedTiles = (
  { reuse, identify }: RegionalCache,
  { solids, decorations: _decorations, ...context }: RegionalContext,
  pool: RegionalPool,
): RegionalPool => {
  const common = identify?.(context);
  const shapes = identify && new Map([...solids].map(([id, solid]) => [id, identify(solid)]));
  const identities = new WeakMap<object, string>();
  return {
    ...pool,
    run: async (job) => {
      const key = identify?.([
        common,
        job.kind === 'leaf'
          ? [job.input, job.input.placements.map(({ packId }) => shapes?.get(packId))]
          : [
              job.level,
              job.x,
              job.z,
              job.rim,
              job.children.map((child) => identities.get(child.columns) ?? child),
            ],
      ]);
      const built = await reuse(
        'tile',
        key,
        () => pool.run(job),
        (tile) =>
          tile.glb.length +
          (tile.voxels?.slices.reduce((n, s) => n + s.length, 0) ?? 0) +
          tile.sidecars.reduce((n, s) => n + s.bytes.length, 0),
      );
      if (key) identities.set(built.columns, key);
      return built;
    },
  };
};
