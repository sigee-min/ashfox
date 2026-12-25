const MAX_GLB_CACHE_BYTES = 64 * 1024 * 1024;
const MAX_GLB_CACHE_ENTRIES = 64;

interface GlbBufferLease {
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

interface Waiter {
  readonly onProgress?: (p: number) => void;
  readonly signal?: AbortSignal;
  readonly resolve: (lease: GlbBufferLease) => void;
  readonly reject: (err: unknown) => void;
  owner: QueueEntry | InflightEntry;
  onAbort?: () => void;
  settled: boolean;
}

interface QueueEntry {
  readonly kind: 'queue';
  readonly key: string;
  readonly shared: boolean;
  readonly fetchFn: typeof fetch;
  readonly waiters: Set<Waiter>;
  requiredBytes: number;
  sizeKnown: boolean;
}

interface InflightEntry {
  readonly kind: 'inflight';
  readonly key: string;
  readonly shared: boolean;
  readonly fetchFn: typeof fetch;
  readonly controller: AbortController;
  readonly waiters: Set<Waiter>;
  reservedBytes: number;
  sizeKnown: boolean;
  finalizing: boolean;
}

const bufferCache = new Map<string, CacheEntry>();
const inflightFetches = new Map<string, InflightEntry>();
const queuedShared = new Map<string, QueueEntry>();
const admissionQueue: QueueEntry[] = [];

let totalCacheBytes = 0;
let transientBytes = 0;
let transientCount = 0;
let stagingBytes = 0;
let inflightCount = 0;
let unknownInflightCount = 0;
let pumping = false;
let pumpPending = false;

const abortError = (): DOMException => new DOMException('Aborted', 'AbortError');
const accountedBytes = (): number => totalCacheBytes + transientBytes + stagingBytes;
const accountedEntries = (): number => bufferCache.size + transientCount + inflightCount;

const hasCapacity = (neededBytes: number, neededSlots: number): boolean =>
  accountedBytes() + neededBytes <= MAX_GLB_CACHE_BYTES &&
  accountedEntries() + neededSlots <= MAX_GLB_CACHE_ENTRIES;

const canFit = (
  neededBytes: number,
  neededSlots: number,
  totalBytes: number,
  otherHeld: boolean,
): boolean =>
  totalBytes > MAX_GLB_CACHE_BYTES ? !otherHeld : hasCapacity(neededBytes, neededSlots);

const hasPinnedEntry = (): boolean => {
  for (const entry of bufferCache.values()) {
    if (entry.holders > 0) return true;
  }
  return false;
};

const hasPinnedOrInflight = (): boolean =>
  transientCount > 0 || inflightCount > 0 || hasPinnedEntry();

const hasOtherPinnedOrInflight = (): boolean =>
  transientCount > 0 || inflightCount > 1 || hasPinnedEntry();

const evictUnpinned = (neededBytes: number, neededSlots: number): void => {
  for (const [key, entry] of bufferCache) {
    if (hasCapacity(neededBytes, neededSlots)) break;
    if (entry.holders > 0) continue;
    entry.cached = false;
    totalCacheBytes -= entry.bytes;
    bufferCache.delete(key);
  }
};

const touchEntry = (entry: CacheEntry): void => {
  if (bufferCache.get(entry.key) !== entry) return;
  bufferCache.delete(entry.key);
  bufferCache.set(entry.key, entry);
};

const parseContentLength = (response: Response): number => {
  const raw = response.headers.get('content-length');
  if (!raw) return 0;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : 0;
};

const setReservation = (req: InflightEntry, nextBytes: number, sizeKnown: boolean): void => {
  stagingBytes += nextBytes - req.reservedBytes;
  req.reservedBytes = nextBytes;
  if (sizeKnown !== req.sizeKnown) {
    unknownInflightCount += req.sizeKnown ? 1 : -1;
    req.sizeKnown = sizeKnown;
  }
};

const tryReserveInflight = (
  req: InflightEntry,
  neededBytes: number,
  sizeKnown: boolean,
): boolean => {
  const targetBytes = Math.max(req.reservedBytes, neededBytes);
  const delta = targetBytes - req.reservedBytes;
  if (delta > 0) evictUnpinned(delta, 0);
  if (!canFit(delta, 0, targetBytes, hasOtherPinnedOrInflight())) return false;
  setReservation(req, targetBytes, sizeKnown);
  return true;
};

const detachWaiter = (waiter: Waiter): void => {
  if (!waiter.onAbort) return;
  waiter.signal?.removeEventListener('abort', waiter.onAbort);
  waiter.onAbort = undefined;
};

const settleReject = (waiter: Waiter, err: unknown): void => {
  if (waiter.settled) return;
  waiter.settled = true;
  detachWaiter(waiter);
  waiter.reject(err);
};

const settleResolve = (waiter: Waiter, lease: GlbBufferLease): void => {
  if (waiter.settled) return;
  waiter.settled = true;
  detachWaiter(waiter);
  waiter.resolve(lease);
};

const removeSharedInflight = (req: InflightEntry): void => {
  if (req.shared && inflightFetches.get(req.key) === req) inflightFetches.delete(req.key);
};

const releaseInflight = (req: InflightEntry): void => {
  removeSharedInflight(req);
  setReservation(req, 0, true);
  inflightCount -= 1;
};

const abortIfIdle = (req: InflightEntry): void => {
  if (req.finalizing || req.waiters.size !== 0) return;
  removeSharedInflight(req);
  req.controller.abort();
};

const removeQueueEntry = (qe: QueueEntry): void => {
  const idx = admissionQueue.indexOf(qe);
  if (idx >= 0) admissionQueue.splice(idx, 1);
  if (qe.shared && queuedShared.get(qe.key) === qe) queuedShared.delete(qe.key);
};

const rejectWaiter = (waiter: Waiter, err: unknown): void => {
  if (waiter.settled) return;
  const current = waiter.owner;
  current.waiters.delete(waiter);
  settleReject(waiter, err);
  if (current.kind === 'queue') {
    if (current.waiters.size === 0) {
      removeQueueEntry(current);
      pumpQueue();
    }
    return;
  }
  abortIfIdle(current);
};

const notifyWaiter = (waiter: Waiter, progress: number): void => {
  if (waiter.settled || !waiter.owner.waiters.has(waiter)) return;
  if (waiter.signal?.aborted) {
    rejectWaiter(waiter, abortError());
    return;
  }
  if (!waiter.onProgress) return;
  try {
    waiter.onProgress(progress);
  } catch (err) {
    rejectWaiter(waiter, err);
  }
};

const notifyWaiters = (owner: QueueEntry | InflightEntry, progress: number): void => {
  for (const waiter of [...owner.waiters]) notifyWaiter(waiter, progress);
};

const attachWaiter = (
  owner: QueueEntry | InflightEntry,
  resolve: (lease: GlbBufferLease) => void,
  reject: (err: unknown) => void,
  onProgress?: (p: number) => void,
  signal?: AbortSignal,
): Waiter => {
  const waiter: Waiter = { onProgress, signal, resolve, reject, owner, settled: false };
  const onAbort = (): void => rejectWaiter(waiter, abortError());
  waiter.onAbort = onAbort;
  signal?.addEventListener('abort', onAbort, { once: true });
  owner.waiters.add(waiter);
  return waiter;
};

const storeEntry = (key: string, buffer: ArrayBuffer): CacheEntry => {
  const bytes = buffer.byteLength;
  evictUnpinned(bytes, 1);
  if (bytes <= MAX_GLB_CACHE_BYTES && hasCapacity(bytes, 1)) {
    const entry: CacheEntry = { key, buffer, bytes, holders: 0, cached: true };
    bufferCache.set(key, entry);
    totalCacheBytes += bytes;
    return entry;
  }
  return { key, buffer, bytes, holders: 0, cached: false };
};

const claimEntry = (entry: CacheEntry): GlbBufferLease => {
  if (entry.cached) touchEntry(entry);
  else if (entry.holders === 0) {
    transientBytes += entry.bytes;
    transientCount += 1;
  }
  entry.holders += 1;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    entry.holders -= 1;
    if (entry.holders !== 0) return;
    if (!entry.cached) {
      transientBytes -= entry.bytes;
      transientCount -= 1;
    }
    pumpQueue();
  };
  return { buffer: entry.buffer, release };
};

const readResponse = async (
  req: InflightEntry,
  response: Response,
): Promise<ArrayBuffer | void> => {
  const { signal } = req.controller;
  const reader = response.body?.getReader();
  let unread = reader;
  const cancel = (): void => {
    void unread?.cancel().catch(() => {});
    unread = undefined;
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (!response.ok) throw new Error(`Failed to fetch GLB (${response.status}): ${req.key}`);
    const declared = parseContentLength(response);
    if (declared > 0) {
      if (!tryReserveInflight(req, declared, true)) return requeueRequest(req, declared, true);
      pumpQueue();
    }
    if (!reader) {
      notifyWaiters(req, 0.5);
      signal.throwIfAborted();
      return await response.arrayBuffer();
    }
    const chunks: Uint8Array[] = [];
    let loaded = 0;
    while (true) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      loaded += value.byteLength;
      if (loaded > req.reservedBytes && !tryReserveInflight(req, loaded, req.sizeKnown)) {
        return requeueRequest(req, loaded, false);
      }
      chunks.push(value);
      notifyWaiters(req, declared > 0 ? Math.min(0.95, loaded / declared) : 0.5);
    }
    unread = undefined;
    return mergeChunks(chunks, loaded);
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader?.releaseLock();
  }
};

const mergeChunks = (chunks: Uint8Array[], loaded: number): ArrayBuffer => {
  if (chunks.length === 1) {
    const only = chunks[0]!;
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
  return merged.buffer;
};

const drainLiveWaiters = (waiters: Set<Waiter>): Waiter[] => {
  const live: Waiter[] = [];
  for (const w of [...waiters]) {
    if (!w.settled && !w.signal?.aborted) {
      live.push(w);
      continue;
    }
    waiters.delete(w);
    settleReject(w, abortError());
  }
  return live;
};

const requeueRequest = (req: InflightEntry, neededBytes: number, sizeKnown: boolean): void => {
  releaseInflight(req);
  const live = drainLiveWaiters(req.waiters);
  req.waiters.clear();
  if (live.length === 0) return;
  const existing = req.shared ? queuedShared.get(req.key) : undefined;
  const qe: QueueEntry = existing ?? {
    kind: 'queue',
    key: req.key,
    shared: req.shared,
    fetchFn: req.fetchFn,
    waiters: new Set<Waiter>(),
    requiredBytes: neededBytes,
    sizeKnown,
  };
  if (neededBytes > qe.requiredBytes) {
    qe.requiredBytes = neededBytes;
    qe.sizeKnown = sizeKnown;
  } else if (neededBytes === qe.requiredBytes && !sizeKnown) {
    qe.sizeKnown = false;
  }
  for (const w of live) {
    w.owner = qe;
    qe.waiters.add(w);
  }
  if (existing) return;
  if (qe.shared) queuedShared.set(qe.key, qe);
  admissionQueue.unshift(qe);
};

const finalizeSuccess = (req: InflightEntry, buffer: ArrayBuffer): void => {
  if (!tryReserveInflight(req, buffer.byteLength, true)) {
    return requeueRequest(req, buffer.byteLength, true);
  }
  req.finalizing = true;
  // Keep the request visible to same-key acquisitions during completion.
  for (const waiter of req.waiters) notifyWaiter(waiter, 1);
  releaseInflight(req);
  const live = drainLiveWaiters(req.waiters);
  req.waiters.clear();
  if (live.length === 0) return;
  const entry = req.shared
    ? storeEntry(req.key, buffer)
    : { key: '', buffer, bytes: buffer.byteLength, holders: 0, cached: false };
  for (const w of live) settleResolve(w, claimEntry(entry));
};

const finalizeFailure = (req: InflightEntry, err: unknown): void => {
  req.finalizing = true;
  releaseInflight(req);
  const waiters = [...req.waiters];
  req.waiters.clear();
  for (const w of waiters) settleReject(w, w.signal?.aborted ? abortError() : err);
};

const runInflight = async (req: InflightEntry): Promise<void> => {
  try {
    const { fetchFn } = req;
    const response = await fetchFn(req.key, { signal: req.controller.signal });
    const buffer = await readResponse(req, response);
    if (!buffer) return;
    req.controller.signal.throwIfAborted();
    finalizeSuccess(req, buffer);
  } catch (err) {
    finalizeFailure(req, err);
  } finally {
    pumpQueue();
  }
};

const canAdmitEntry = (qe: QueueEntry): boolean => {
  if (unknownInflightCount > 0) return false;
  const required = qe.requiredBytes > 0 ? qe.requiredBytes : 1;
  evictUnpinned(required, 1);
  return canFit(required, 1, qe.requiredBytes, hasPinnedOrInflight());
};

const startQueuedEntry = (qe: QueueEntry): void => {
  const initialBytes = qe.requiredBytes > 0 ? qe.requiredBytes : 1;
  const initialKnown = qe.sizeKnown;
  stagingBytes += initialBytes;
  inflightCount += 1;
  if (!initialKnown) unknownInflightCount += 1;
  const req: InflightEntry = {
    kind: 'inflight',
    key: qe.key,
    shared: qe.shared,
    fetchFn: qe.fetchFn,
    controller: new AbortController(),
    waiters: qe.waiters,
    reservedBytes: initialBytes,
    sizeKnown: initialKnown,
    finalizing: false,
  };
  for (const w of req.waiters) w.owner = req;
  if (req.shared) inflightFetches.set(req.key, req);
  void runInflight(req);
};

const resolveQueueHit = (qe: QueueEntry, hit: CacheEntry): void => {
  notifyWaiters(qe, 1);
  const live = drainLiveWaiters(qe.waiters);
  qe.waiters.clear();
  for (const w of live) settleResolve(w, claimEntry(hit));
};

const pumpOnce = (): void => {
  while (admissionQueue.length > 0) {
    const qe = admissionQueue[0]!;
    if (qe.waiters.size === 0) {
      removeQueueEntry(qe);
      continue;
    }
    if (qe.shared) {
      const hit = bufferCache.get(qe.key);
      if (hit) {
        removeQueueEntry(qe);
        resolveQueueHit(qe, hit);
        continue;
      }
    }
    if (!canAdmitEntry(qe)) break;
    removeQueueEntry(qe);
    startQueuedEntry(qe);
  }
};

const pumpQueue = (): void => {
  if (pumping) {
    pumpPending = true;
    return;
  }
  pumping = true;
  try {
    do {
      pumpPending = false;
      pumpOnce();
    } while (pumpPending);
  } finally {
    pumping = false;
  }
};

/** Acquires a pinned GLB buffer lease from the byte- and count-bounded LRU cache. */
export const acquireGlbBuffer = (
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
  if (signal?.aborted) return Promise.reject(abortError());
  const shared = !fetchFn;
  if (shared) {
    const cached = bufferCache.get(src);
    if (cached) {
      if (!onProgress) return Promise.resolve(claimEntry(cached));
      const lease = claimEntry(cached);
      try {
        onProgress(1);
        if (signal?.aborted) {
          lease.release();
          return Promise.reject(abortError());
        }
        return Promise.resolve(lease);
      } catch (err) {
        lease.release();
        return Promise.reject(err);
      }
    }
  }
  return new Promise<GlbBufferLease>((resolve, reject) => {
    if (shared) {
      const target = inflightFetches.get(src) ?? queuedShared.get(src);
      if (target) {
        const waiter = attachWaiter(target, resolve, reject, onProgress, signal);
        notifyWaiter(waiter, 0.25);
        return;
      }
    }
    const qe: QueueEntry = {
      kind: 'queue',
      key: src,
      shared,
      fetchFn: fetchFn ?? globalThis.fetch,
      waiters: new Set<Waiter>(),
      requiredBytes: 0,
      sizeKnown: false,
    };
    attachWaiter(qe, resolve, reject, onProgress, signal);
    if (shared) queuedShared.set(src, qe);
    admissionQueue.push(qe);
    pumpQueue();
  });
};
