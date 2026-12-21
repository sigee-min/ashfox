const MAX_CACHE_BYTES = 64 * 1024 * 1024;

interface InflightEntry {
  readonly controller: AbortController;
  waiters: number;
  promise: Promise<ArrayBuffer>;
}

const bufferCache = new Map<string, ArrayBuffer>();
const inflightFetches = new Map<string, InflightEntry>();
let totalCacheBytes = 0;

const touchLru = (key: string, value: ArrayBuffer): void => {
  const prev = bufferCache.get(key);
  if (prev) {
    totalCacheBytes -= prev.byteLength;
    bufferCache.delete(key);
  }
  const bytes = value?.byteLength ?? 0;
  if (bytes > MAX_CACHE_BYTES) return;
  while (bufferCache.size > 0 && totalCacheBytes + bytes > MAX_CACHE_BYTES) {
    const oldestKey = bufferCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestVal = bufferCache.get(oldestKey);
    totalCacheBytes -= oldestVal?.byteLength ?? 0;
    bufferCache.delete(oldestKey);
  }
  bufferCache.set(key, value);
  totalCacheBytes += bytes;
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
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress?.(Math.min(0.95, loaded / total));
  }
  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress?.(1);
  return merged.buffer;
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
): Promise<ArrayBuffer> => {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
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
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (buffer) => leave() && resolve(buffer),
      (err) => leave() && reject(err),
    );
  });
};

const startSharedFetch = (src: string, onProgress?: (p: number) => void): InflightEntry => {
  const controller = new AbortController();
  const entry: InflightEntry = {
    controller,
    waiters: 0,
    promise: Promise.resolve(new ArrayBuffer(0)),
  };
  entry.promise = (async () => {
    const response = await fetch(src, { signal: controller.signal });
    if (!response.ok) throw new Error(`Failed to fetch GLB (${response.status}): ${src}`);
    const buffer = await readWithProgress(response, onProgress);
    touchLru(src, buffer);
    return buffer;
  })().finally(() => {
    if (inflightFetches.get(src) === entry) inflightFetches.delete(src);
  });
  inflightFetches.set(src, entry);
  return entry;
};

/** Fetches a GLB into the 64MB byte-budgeted zero-copy LRU buffer cache. */
export const fetchGlbBuffer = async (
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
): Promise<ArrayBuffer> => {
  if (fetchFn) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const response = await fetchFn(src, { signal });
    if (!response.ok) throw new Error(`Failed to fetch GLB (${response.status}): ${src}`);
    return readWithProgress(response, onProgress);
  }
  const cached = bufferCache.get(src);
  if (cached) {
    touchLru(src, cached);
    onProgress?.(1);
    return cached;
  }
  const existing = inflightFetches.get(src);
  if (existing) onProgress?.(0.25);
  const entry = existing ?? startSharedFetch(src, onProgress);
  const buffer = await waitShared(src, entry, signal);
  onProgress?.(1);
  return buffer;
};
