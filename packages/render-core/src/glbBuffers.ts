export const MAX_GLB_CACHE_BYTES = 64 * 1024 * 1024;
export const MAX_GLB_CACHE_ENTRIES = 64;

export interface GlbBufferLease {
  readonly buffer: ArrayBuffer;
  readonly release: () => void;
}

interface CacheEntry {
  readonly key: string;
  readonly buffer: ArrayBuffer;
  readonly bytes: number;
  holders: number;
  cached: boolean;
}

interface InflightEntry {
  readonly controller: AbortController;
  waiters: number;
  promise: Promise<CacheEntry>;
}

interface PressureWaiter {
  readonly resolve: () => void;
  readonly reject: (err: unknown) => void;
}

const bufferCache = new Map<string, CacheEntry>();
const inflightFetches = new Map<string, InflightEntry>();
const pressureWaiters: PressureWaiter[] = [];
let totalCacheBytes = 0;
let transientPinnedBytes = 0;
let transientPinnedCount = 0;

const abortError = (): DOMException => new DOMException('Aborted', 'AbortError');

const hasCapacity = (neededBytes: number, neededSlots: number): boolean =>
  totalCacheBytes + transientPinnedBytes + neededBytes <= MAX_GLB_CACHE_BYTES &&
  bufferCache.size + transientPinnedCount + neededSlots <= MAX_GLB_CACHE_ENTRIES;

const hasPinned = (): boolean => {
  if (transientPinnedCount > 0) return true;
  for (const entry of bufferCache.values()) {
    if (entry.holders > 0) return true;
  }
  return false;
};

const evictUnpinned = (neededBytes: number, neededSlots: number): void => {
  for (const [key, entry] of bufferCache) {
    if (hasCapacity(neededBytes, neededSlots)) break;
    if (entry.holders > 0) continue;
    entry.cached = false;
    totalCacheBytes -= entry.bytes;
    bufferCache.delete(key);
  }
};

const notifyPressure = (): void => {
  if (pressureWaiters.length === 0) return;
  evictUnpinned(1, 1);
  if (hasCapacity(1, 1) || !hasPinned()) pressureWaiters.shift()?.resolve();
};

const waitForCapacity = async (signal?: AbortSignal): Promise<void> => {
  while (true) {
    if (signal?.aborted) throw abortError();
    evictUnpinned(1, 1);
    if (hasCapacity(1, 1) || !hasPinned()) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = (): void => signal?.removeEventListener('abort', onAbort);
      const waiter: PressureWaiter = {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      };
      const onAbort = (): void => {
        const idx = pressureWaiters.indexOf(waiter);
        if (idx >= 0) pressureWaiters.splice(idx, 1);
        waiter.reject(abortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      pressureWaiters.push(waiter);
    });
  }
};

const touchEntry = (entry: CacheEntry): void => {
  if (bufferCache.get(entry.key) !== entry) return;
  bufferCache.delete(entry.key);
  bufferCache.set(entry.key, entry);
};

const storeEntry = (key: string, buffer: ArrayBuffer): CacheEntry => {
  const prev = bufferCache.get(key);
  if (prev && prev.holders === 0) {
    prev.cached = false;
    totalCacheBytes -= prev.bytes;
    bufferCache.delete(key);
  }
  const bytes = buffer?.byteLength ?? 0;
  evictUnpinned(bytes, 1);
  if (bytes <= MAX_GLB_CACHE_BYTES && hasCapacity(bytes, 1)) {
    const entry: CacheEntry = { key, buffer, bytes, holders: 0, cached: true };
    bufferCache.set(key, entry);
    totalCacheBytes += bytes;
    notifyPressure();
    return entry;
  }
  return { key, buffer, bytes, holders: 0, cached: false };
};

const claimEntry = (entry: CacheEntry): GlbBufferLease => {
  if (entry.cached) touchEntry(entry);
  else if (entry.holders === 0) {
    transientPinnedBytes += entry.bytes;
    transientPinnedCount += 1;
  }
  entry.holders += 1;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    entry.holders -= 1;
    if (entry.holders !== 0) return;
    if (!entry.cached) {
      transientPinnedBytes -= entry.bytes;
      transientPinnedCount -= 1;
    } else if (!hasCapacity(0, 0)) {
      entry.cached = false;
      if (bufferCache.get(entry.key) === entry) {
        bufferCache.delete(entry.key);
        totalCacheBytes -= entry.bytes;
      }
    }
    notifyPressure();
  };
  return { buffer: entry.buffer, release };
};

const readWithProgress = async (
  response: Response,
  onProgress?: (p: number) => void,
): Promise<ArrayBuffer> => {
  const total = Number(response.headers.get('content-length')) || 0;
  if (!response.body || total <= 0) {
    onProgress?.(0.5);
    const buffer = await response.arrayBuffer();
    onProgress?.(1);
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.byteLength;
      onProgress?.(Math.min(0.95, loaded / total));
    }
    if (chunks.length === 1) {
      const only = chunks[0]!;
      onProgress?.(1);
      if (
        only.byteOffset === 0 &&
        only.byteLength === only.buffer.byteLength &&
        only.buffer instanceof ArrayBuffer
      ) {
        return only.buffer;
      }
    }
    const merged = new Uint8Array(loaded);
    let offset = 0;
    for (let i = 0; i < chunks.length; i += 1) {
      const chunk = chunks[i]!;
      merged.set(chunk, offset);
      offset += chunk.byteLength;
      chunks[i] = new Uint8Array(0);
    }
    onProgress?.(1);
    return merged.buffer;
  } finally {
    chunks.length = 0;
  }
};

const abortIfIdle = (src: string, entry: InflightEntry): void => {
  if (entry.waiters !== 0) return;
  if (inflightFetches.get(src) === entry) inflightFetches.delete(src);
  entry.controller.abort();
};

const waitShared = (
  src: string,
  entry: InflightEntry,
  signal?: AbortSignal,
): Promise<GlbBufferLease> => {
  if (signal?.aborted) {
    abortIfIdle(src, entry);
    return Promise.reject(abortError());
  }
  entry.waiters += 1;
  return new Promise((resolve, reject) => {
    let done = false;
    const leave = (): boolean => {
      if (done) return false;
      done = true;
      entry.waiters -= 1;
      signal?.removeEventListener('abort', onAbort);
      return true;
    };
    const onAbort = (): void => {
      if (!leave()) return;
      abortIfIdle(src, entry);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (cached) => {
        if (!leave()) return;
        if (signal?.aborted) {
          reject(abortError());
          return;
        }
        resolve(claimEntry(cached));
      },
      (err) => leave() && reject(err),
    );
  });
};

const startSharedFetch = (src: string, onProgress?: (p: number) => void): InflightEntry => {
  const controller = new AbortController();
  const entry: InflightEntry = {
    controller,
    waiters: 0,
    promise: new Promise<CacheEntry>(() => {}),
  };
  entry.promise = (async () => {
    const response = await fetch(src, { signal: controller.signal });
    if (!response.ok) throw new Error(`Failed to fetch GLB (${response.status}): ${src}`);
    const buffer = await readWithProgress(response, onProgress);
    if (controller.signal.aborted || entry.waiters === 0) throw abortError();
    return storeEntry(src, buffer);
  })().finally(() => {
    if (inflightFetches.get(src) === entry) inflightFetches.delete(src);
    notifyPressure();
  });
  inflightFetches.set(src, entry);
  return entry;
};

/** Acquires a pinned GLB buffer lease from the byte- and count-bounded LRU cache. */
export const acquireGlbBuffer = async (
  src: string,
  {
    onProgress,
    signal,
    fetchFn,
  }: {
    readonly onProgress?: (p: number) => void;
    readonly signal?: AbortSignal;
    readonly fetchFn?: typeof fetch;
  } = {},
): Promise<GlbBufferLease> => {
  if (fetchFn) {
    if (signal?.aborted) throw abortError();
    const response = await fetchFn(src, { signal });
    if (!response.ok) throw new Error(`Failed to fetch GLB (${response.status}): ${src}`);
    const buffer = await readWithProgress(response, onProgress);
    return { buffer, release: () => {} };
  }
  const cached = bufferCache.get(src);
  if (cached) {
    onProgress?.(1);
    return claimEntry(cached);
  }
  let existing = inflightFetches.get(src);
  if (existing) onProgress?.(0.25);
  else {
    if (signal?.aborted) throw abortError();
    evictUnpinned(1, 1);
    if (!hasCapacity(1, 1) && hasPinned()) {
      await waitForCapacity(signal);
      if (signal?.aborted) throw abortError();
    }
    const raced = bufferCache.get(src);
    if (raced) {
      onProgress?.(1);
      return claimEntry(raced);
    }
    existing = inflightFetches.get(src);
    if (existing) onProgress?.(0.25);
    else existing = startSharedFetch(src, onProgress);
  }
  const lease = await waitShared(src, existing, signal);
  onProgress?.(1);
  return lease;
};

/** Fetches a GLB into the byte- and count-bounded zero-copy LRU buffer cache. */
export const fetchGlbBuffer = async (
  src: string,
  opts: {
    readonly onProgress?: (p: number) => void;
    readonly signal?: AbortSignal;
    readonly fetchFn?: typeof fetch;
  } = {},
): Promise<ArrayBuffer> => {
  const lease = await acquireGlbBuffer(src, opts);
  lease.release();
  return lease.buffer;
};
