/**
 * Shared, generation-bound world delivery reader for Three.js runtimes.
 *
 * Consumes `delivery.json` (`ashfox-world-delivery` v1) with world-relative paths
 * resolved against the caller's delivery URL (origin-relocatable). Separates
 * active holders from in-flight waiters, bounds concurrency and out-of-order
 * multipart staging memory, verifies part and reassembled SHA-256 digests before
 * exposure, revokes object URLs on final release, and keeps reload sources durable.
 */

import {
  WORLD_DELIVERY_CONCURRENCY,
  WORLD_DELIVERY_FILE,
  WORLD_DELIVERY_MAX_FILES,
  WORLD_DELIVERY_MAX_FILE_BYTES,
  WORLD_DELIVERY_MAX_PARTS,
  WORLD_HOSTED_MAX_FILE_BYTES,
  WORLD_OOO_MAX_BYTES,
  WORLD_PART_MAX_BYTES,
  validateWorldDelivery,
  worldDeliveryGenerationPayload,
  type WorldDeliveryFileRecord,
  type WorldDeliveryLayout,
  type WorldDeliveryLimits,
  type WorldDeliveryManifest,
} from '../../spec/worldDelivery';
import { DEFAULT_ATLAS_SAMPLER_KEY, canonicalSamplerKey, fetchScopeToken } from './assets';

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;

const rotr = (v: number, n: number): number => (v >>> n) | (v << (32 - n));

const toHex = (bytes: Uint8Array): string => {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
};

interface IncrementalSha256 {
  update(chunk: Uint8Array): void;
  digestHex(): string;
}

/** Pure FIPS 180-4 incremental SHA-256 hasher (zero external or Node dependencies). */
export const createSha256 = (): IncrementalSha256 => {
  const state = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);
  const block = new Uint8Array(64);
  const blockView = new DataView(block.buffer);
  let blockLen = 0;
  let totalBytes = 0;

  const compress = (): void => {
    for (let i = 0; i < 16; i += 1) w[i] = blockView.getUint32(i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e!, 6) ^ rotr(e!, 11) ^ rotr(e!, 25);
      const ch = (e! & f!) ^ (~e! & g!);
      const t1 = (h! + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a!, 2) ^ rotr(a!, 13) ^ rotr(a!, 22);
      const maj = (a! & b!) ^ (a! & c!) ^ (b! & c!);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d! + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    state[0] = (state[0]! + a!) >>> 0;
    state[1] = (state[1]! + b!) >>> 0;
    state[2] = (state[2]! + c!) >>> 0;
    state[3] = (state[3]! + d!) >>> 0;
    state[4] = (state[4]! + e!) >>> 0;
    state[5] = (state[5]! + f!) >>> 0;
    state[6] = (state[6]! + g!) >>> 0;
    state[7] = (state[7]! + h!) >>> 0;
  };

  const update = (chunk: Uint8Array): void => {
    totalBytes += chunk.byteLength;
    let offset = 0;
    while (offset < chunk.byteLength) {
      const copyLen = Math.min(64 - blockLen, chunk.byteLength - offset);
      block.set(chunk.subarray(offset, offset + copyLen), blockLen);
      blockLen += copyLen;
      offset += copyLen;
      if (blockLen === 64) {
        compress();
        blockLen = 0;
      }
    }
  };

  const digestHex = (): string => {
    const bitLen = totalBytes * 8;
    block[blockLen++] = 0x80;
    if (blockLen > 56) {
      block.fill(0, blockLen, 64);
      compress();
      blockLen = 0;
    }
    block.fill(0, blockLen, 56);
    blockView.setUint32(56, Math.floor(bitLen / 0x100000000), false);
    blockView.setUint32(60, bitLen >>> 0, false);
    compress();
    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    for (let i = 0; i < 8; i += 1) outView.setUint32(i * 4, state[i]!, false);
    return toHex(out);
  };

  return { update, digestHex };
};

const sha256TextHex = (text: string): string => {
  const hasher = createSha256();
  hasher.update(new TextEncoder().encode(text));
  return hasher.digestHex();
};

const sha256BytesHex = async (bytes: Uint8Array): Promise<string> => {
  const subtle = globalThis.crypto?.subtle;
  if (typeof subtle?.digest === 'function') {
    const copy =
      bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
        ? (bytes as Uint8Array<ArrayBuffer>)
        : new Uint8Array(bytes);
    return toHex(new Uint8Array(await subtle.digest('SHA-256', copy)));
  }
  const hasher = createSha256();
  hasher.update(bytes);
  return hasher.digestHex();
};

const extractGlbTextureRefs = (buffer: ArrayBufferLike | Uint8Array): Map<string, Set<string>> => {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const refs = new Map<string, Set<string>>();
  if (bytes.byteLength < 20) return refs;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return refs;
  const jsonLen = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLen > bytes.byteLength) return refs;
  const doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen))) as {
    textures?: Array<{ source?: number; sampler?: number }>;
    images?: Array<{ uri?: string }>;
    samplers?: Array<{
      magFilter?: number;
      minFilter?: number;
      wrapS?: number;
      wrapT?: number;
    }>;
    materials?: Array<{ extras?: { ashfoxTerrainArray?: { normalUri?: string } } }>;
  };
  const add = (uri: unknown, key: string): void => {
    if (typeof uri !== 'string' || /^(data:|blob:)/iu.test(uri)) return;
    const set = refs.get(uri) ?? new Set<string>();
    set.add(key);
    refs.set(uri, set);
  };
  for (const tex of doc.textures ?? []) {
    const uri = tex.source === undefined ? undefined : doc.images?.[tex.source]?.uri;
    const sampler = tex.sampler === undefined ? null : (doc.samplers?.[tex.sampler] ?? null);
    add(uri, canonicalSamplerKey(sampler));
  }
  for (const mat of doc.materials ?? []) {
    add(mat.extras?.ashfoxTerrainArray?.normalUri, DEFAULT_ATLAS_SAMPLER_KEY);
  }
  return refs;
};

const abortError = (): DOMException => new DOMException('Aborted', 'AbortError');

const baseOrigin = (): string =>
  typeof window !== 'undefined' && window.location?.href
    ? window.location.href
    : 'http://127.0.0.1/';

const stripQueryHash = (url: string, origin = baseOrigin()): string => {
  try {
    const parsed = new URL(url, origin);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/u)[0] ?? url;
  }
};

const VERSION_QUERY_RE = /^[a-f0-9]{12}$/u;

const deliveryUrlFor = (manifestOrDeliveryUrl: string): string => {
  const parsed = new URL(manifestOrDeliveryUrl, baseOrigin());
  const delivery = parsed.pathname.endsWith(`/${WORLD_DELIVERY_FILE}`)
    ? parsed
    : new URL(WORLD_DELIVERY_FILE, parsed);
  const version = parsed.searchParams.get('v');
  delivery.search = version && VERSION_QUERY_RE.test(version) ? `?v=${version}` : '';
  delivery.hash = '';
  return delivery.href;
};

const resolveRelativeUrl = (baseDirUrl: string, relPath: string): string =>
  new URL(relPath, baseDirUrl).href;

const revokeBlobUrl = (url: string): void => {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
};

interface Limiter {
  readonly max: number;
  <T>(task: () => Promise<T>): Promise<T>;
}

const createLimiter = (max: number): Limiter => {
  let active = 0;
  const waiters: Array<() => void> = [];
  const run = (async <T>(task: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => waiters.push(resolve));
    active += 1;
    try {
      return await task();
    } finally {
      active -= 1;
      waiters.shift()?.();
    }
  }) as Limiter;
  Object.defineProperty(run, 'max', { value: max });
  return run;
};

export interface WorldDeliveryStats {
  readonly fetchCalls: number;
  readonly activeHolders: number;
  readonly activeWaiters: number;
  readonly activeLeases: number;
  readonly activeBlobs: number;
  readonly stagingBytes: number;
  readonly peakStagingBytes: number;
  readonly peakRetainedBytes: number;
  readonly revokedUrls: number;
}

export interface WorldDeliveryLease {
  readonly url: string;
  readonly release: () => void;
}

export interface WorldDeliveryOptions extends WorldDeliveryLimits {
  readonly signal?: AbortSignal;
  readonly fetchFn?: typeof fetch;
  readonly expectedId?: string;
  readonly expectedLayout?: WorldDeliveryLayout;
  readonly expectedGeneration?: string;
  readonly maxConcurrency?: number;
  readonly maxStagingBytes?: number;
  readonly maxRetainedBytes?: number;
  readonly loadGlbImpl?: (url: string, opts: Record<string, unknown>) => unknown;
}

export interface WorldDeliveryHandle {
  readonly deliveryUrl: string;
  readonly baseDirUrl: string;
  readonly inventory: WorldDeliveryManifest;
  readonly acquireBlobUrl: (
    relPath: string,
    opts?: { readonly signal?: AbortSignal },
  ) => Promise<WorldDeliveryLease>;
  readonly readEntryBytes: (
    relPath: string,
    opts?: { readonly signal?: AbortSignal },
  ) => Promise<Uint8Array>;
  readonly resolveBlobUrl: (url: string) => string;
  readonly prepareBuffer: (
    buffer: ArrayBufferLike | Uint8Array,
    resourcePath: string,
    signal?: AbortSignal,
    isTextureLive?: (uri: string, samplerKey: string) => boolean,
  ) => Promise<() => void>;
  readonly loadGlb: (url: string, opts?: Record<string, unknown>) => unknown;
  readonly registerSkippedPaths: (relPaths: readonly string[]) => () => void;
  readonly fetchFn: typeof fetch;
  readonly stats: () => WorldDeliveryStats;
  readonly dispose: () => void;
}

interface Waitable<T> {
  waiters: number;
  readonly promise: Promise<T>;
}

const waitForShared = <T, R>(
  entry: Waitable<T>,
  signal: AbortSignal | undefined,
  onCancel: (() => void) | undefined,
  onClaim: (value: T) => R,
): Promise<R> => {
  if (signal?.aborted) return Promise.reject(abortError());
  entry.waiters += 1;
  return new Promise<R>((resolve, reject) => {
    let settled = false;
    const leave = (): boolean => {
      if (settled) return false;
      settled = true;
      entry.waiters -= 1;
      signal?.removeEventListener('abort', onAbort);
      return true;
    };
    const onAbort = (): void => {
      if (!leave()) return;
      onCancel?.();
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (!leave()) return;
        try {
          resolve(onClaim(value));
        } catch (err) {
          reject(err);
        }
      },
      (err) => {
        if (leave()) reject(err);
      },
    );
  });
};

interface SharedCounters {
  fetchCalls: number;
  activeLeases: number;
  stagingBytes: number;
  peakStagingBytes: number;
  retainedBytes: number;
  peakRetainedBytes: number;
  revokedUrls: number;
}

interface BlobRecord {
  readonly url: string;
  readonly size: number;
  holders: number;
  readonly inflight: InflightBlob;
  evicted: boolean;
}

interface InflightBlob {
  readonly controller: AbortController;
  waiters: number;
  record: BlobRecord | null;
  promise: Promise<BlobRecord>;
}

interface LoadedInventory {
  readonly inventory: WorldDeliveryManifest;
  readonly baseDirUrl: string;
  readonly byPath: Map<string, WorldDeliveryFileRecord>;
  readonly byCleanUrl: Map<string, WorldDeliveryFileRecord>;
}

interface SharedDelivery {
  readonly controller: AbortController;
  readonly limit: Limiter;
  readonly origin: string;
  readonly maxStagingBytes: number;
  readonly maxRetainedBytes: number;
  readonly counters: SharedCounters;
  holders: number;
  waiters: number;
  readonly promise: Promise<LoadedInventory>;
  readonly blobs: Map<string, BlobRecord>;
  readonly inflightBlobs: Map<string, InflightBlob>;
  readonly skippedPaths: Map<string, number>;
  scopedFetch?: typeof fetch;
  disposed: boolean;
}

const trackStaging = (counters: SharedCounters, delta: number): void => {
  counters.stagingBytes += delta;
  if (counters.stagingBytes > counters.peakStagingBytes) {
    counters.peakStagingBytes = counters.stagingBytes;
  }
};

const trackRetained = (counters: SharedCounters, delta: number): void => {
  counters.retainedBytes += delta;
  if (counters.retainedBytes > counters.peakRetainedBytes) {
    counters.peakRetainedBytes = counters.retainedBytes;
  }
};

const fetchVerifiedBytes = async (
  url: string,
  size: number,
  expectedSha256: string,
  label: string,
  fetchFn: typeof fetch,
  counters: SharedCounters,
  signal?: AbortSignal,
): Promise<Uint8Array> => {
  if (signal?.aborted) throw abortError();
  counters.fetchCalls += 1;
  const res = await fetchFn(url, { signal });
  if (!res.ok) throw new Error(`Failed to fetch ${label} (${res.status}): ${url}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (signal?.aborted) throw abortError();
  if (bytes.byteLength !== size) {
    throw new Error(`Size mismatch for ${label}: ${bytes.byteLength} !== ${size}`);
  }
  const digest = await sha256BytesHex(bytes);
  if (digest !== expectedSha256) {
    throw new Error(`Digest mismatch for ${label}: ${digest} !== ${expectedSha256}`);
  }
  if (signal?.aborted) throw abortError();
  return bytes;
};

interface ReadContext {
  readonly baseDirUrl: string;
  readonly fetchFn: typeof fetch;
  readonly limit: Limiter;
  readonly counters: SharedCounters;
  readonly maxStagingBytes: number;
  readonly signal?: AbortSignal;
}

interface SplitState {
  readonly entry: WorldDeliveryFileRecord;
  readonly parts: readonly NonNullable<WorldDeliveryFileRecord['parts']>[number][];
  readonly ctx: ReadContext;
  readonly localAbort: AbortController;
  readonly verifier: IncrementalSha256;
  readonly ready: Map<number, Uint8Array>;
  readonly onChunk: (chunk: Uint8Array, index: number) => void;
  readonly wake: () => void;
  nextFetch: number;
  nextCommit: number;
  reservedBytes: number;
  inflight: number;
  totalBytes: number;
  failed: unknown;
}

const adjustStaging = (state: SplitState, delta: number): void => {
  state.reservedBytes += delta;
  trackStaging(state.ctx.counters, delta);
};

const releaseReady = (state: SplitState, index: number): Uint8Array => {
  const bytes = state.ready.get(index)!;
  state.ready.delete(index);
  adjustStaging(state, -bytes.byteLength);
  return bytes;
};

const drainReadyChunks = (state: SplitState): void => {
  while (state.ready.has(state.nextCommit)) {
    const bytes = releaseReady(state, state.nextCommit);
    state.totalBytes += bytes.byteLength;
    state.verifier.update(bytes);
    state.onChunk(bytes, state.nextCommit);
    state.nextCommit += 1;
  }
};

const startSplitPart = (state: SplitState, index: number): void => {
  const part = state.parts[index]!;
  if (part.size > state.ctx.maxStagingBytes) {
    state.failed = new Error(`World delivery ${state.entry.path}[${index}] exceeds staging cap`);
    state.localAbort.abort();
    return;
  }
  state.inflight += 1;
  adjustStaging(state, part.size);
  let inserted = false;
  void state.ctx
    .limit(async () => {
      const bytes = await fetchVerifiedBytes(
        resolveRelativeUrl(state.ctx.baseDirUrl, part.path),
        part.size,
        part.sha256,
        `${state.entry.path}[${index}]`,
        state.ctx.fetchFn,
        state.ctx.counters,
        state.localAbort.signal,
      );
      if (state.failed || state.localAbort.signal.aborted) return;
      state.ready.set(index, bytes);
      inserted = true;
      drainReadyChunks(state);
    })
    .catch((err: unknown) => {
      if (!state.failed) {
        state.failed = err;
        state.localAbort.abort();
      }
    })
    .finally(() => {
      if (!inserted) adjustStaging(state, -part.size);
      state.inflight -= 1;
      state.wake();
    });
};

const readSplitFileChunks = async (
  entry: WorldDeliveryFileRecord,
  ctx: ReadContext,
  onChunk: (chunk: Uint8Array, index: number) => void,
): Promise<void> => {
  if (ctx.signal?.aborted) throw abortError();
  const parts = entry.parts!;
  const maxAhead = Math.max(1, ctx.limit.max);
  let notify: (() => void) | null = null;
  const wake = (): void => {
    const fn = notify;
    notify = null;
    fn?.();
  };
  const localAbort = new AbortController();
  const onParentAbort = (): void => {
    localAbort.abort();
    wake();
  };
  ctx.signal?.addEventListener('abort', onParentAbort, { once: true });
  const state: SplitState = {
    entry,
    parts,
    ctx,
    localAbort,
    verifier: createSha256(),
    ready: new Map(),
    onChunk,
    wake,
    nextFetch: 0,
    nextCommit: 0,
    reservedBytes: 0,
    inflight: 0,
    totalBytes: 0,
    failed: null,
  };
  try {
    while (state.nextCommit < parts.length) {
      if (state.failed) throw state.failed;
      if (localAbort.signal.aborted) throw abortError();
      while (state.nextFetch < parts.length && state.inflight < maxAhead && !state.failed) {
        const part = parts[state.nextFetch]!;
        const ahead = state.nextFetch > state.nextCommit;
        const overWindow =
          ahead &&
          (state.nextFetch - state.nextCommit >= maxAhead ||
            state.reservedBytes + part.size > ctx.maxStagingBytes);
        if (overWindow) break;
        startSplitPart(state, state.nextFetch++);
      }
      if (state.nextCommit < parts.length && !state.failed) {
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }
    }
    if (state.failed) throw state.failed;
    if (localAbort.signal.aborted) throw abortError();
    if (state.totalBytes !== entry.size || state.verifier.digestHex() !== entry.sha256) {
      throw new Error(`Reassembled digest mismatch for ${entry.path}`);
    }
  } finally {
    ctx.signal?.removeEventListener('abort', onParentAbort);
    localAbort.abort();
    for (const index of [...state.ready.keys()]) releaseReady(state, index);
  }
};

const readEntryBlob = async (entry: WorldDeliveryFileRecord, ctx: ReadContext): Promise<Blob> => {
  if (!entry.parts) {
    const bytes = await fetchVerifiedBytes(
      resolveRelativeUrl(ctx.baseDirUrl, entry.path),
      entry.size,
      entry.sha256,
      entry.path,
      ctx.fetchFn,
      ctx.counters,
      ctx.signal,
    );
    return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: entry.mediaType });
  }
  const blobParts: Blob[] = new Array(entry.parts.length);
  await readSplitFileChunks(entry, ctx, (chunk, index) => {
    blobParts[index] = new Blob([chunk as Uint8Array<ArrayBuffer>]);
  });
  return new Blob(blobParts, { type: entry.mediaType });
};

const readEntryBytesWithContext = async (
  entry: WorldDeliveryFileRecord,
  ctx: ReadContext,
): Promise<Uint8Array> => {
  if (!entry.parts) {
    return fetchVerifiedBytes(
      resolveRelativeUrl(ctx.baseDirUrl, entry.path),
      entry.size,
      entry.sha256,
      entry.path,
      ctx.fetchFn,
      ctx.counters,
      ctx.signal,
    );
  }
  const out = new Uint8Array(entry.size);
  await readSplitFileChunks(entry, ctx, (chunk, index) => {
    out.set(chunk, entry.parts![index]!.offset);
  });
  return out;
};

/** Fetches and validates a world `delivery.json` manifest before exposing any record. */
export const loadWorldDelivery = async (
  deliveryUrl: string,
  options: WorldDeliveryOptions = {},
  counters?: SharedCounters,
): Promise<WorldDeliveryManifest> => {
  const fetchFn = options.fetchFn ?? fetch;
  if (counters) counters.fetchCalls += 1;
  const res = await fetchFn(deliveryUrl, { signal: options.signal });
  if (!res.ok) throw new Error(`Failed to fetch world delivery (${res.status}): ${deliveryUrl}`);
  const rawBytes = new Uint8Array(await res.arrayBuffer());
  const manifest = validateWorldDelivery(JSON.parse(new TextDecoder().decode(rawBytes)), options);
  if (manifest.layout === 'hosted' && rawBytes.byteLength > WORLD_HOSTED_MAX_FILE_BYTES) {
    throw new Error(`Hosted world delivery manifest exceeds Pages cap: ${rawBytes.byteLength}`);
  }
  const computed = sha256TextHex(
    worldDeliveryGenerationPayload(manifest.id, manifest.layout, manifest.files),
  );
  if (computed !== manifest.generation) {
    throw new Error(`World delivery generation mismatch: ${manifest.generation} !== ${computed}`);
  }
  return manifest;
};

const sharedDeliveries = new Map<string, SharedDelivery>();

const maybeEvictBlob = (shared: SharedDelivery, relPath: string, rec: BlobRecord | null): void => {
  if (!rec || rec.evicted || rec.holders > 0 || rec.inflight.waiters > 0) return;
  rec.evicted = true;
  if (shared.blobs.get(relPath) === rec) shared.blobs.delete(relPath);
  revokeBlobUrl(rec.url);
  shared.counters.revokedUrls += 1;
  trackRetained(shared.counters, -rec.size);
};

const releaseSharedDelivery = (cacheKey: string, shared: SharedDelivery): void => {
  if (shared.disposed) return;
  if (shared.holders > 0 || shared.waiters > 0) return;
  shared.disposed = true;
  if (sharedDeliveries.get(cacheKey) === shared) sharedDeliveries.delete(cacheKey);
  shared.controller.abort();
  for (const inf of shared.inflightBlobs.values()) inf.controller.abort();
  shared.inflightBlobs.clear();
  for (const rec of shared.blobs.values()) {
    if (!rec.evicted) {
      rec.evicted = true;
      revokeBlobUrl(rec.url);
      shared.counters.revokedUrls += 1;
      trackRetained(shared.counters, -rec.size);
    }
  }
  shared.blobs.clear();
};

const snapshotStats = (shared: SharedDelivery): WorldDeliveryStats => ({
  fetchCalls: shared.counters.fetchCalls,
  activeHolders: shared.holders,
  activeWaiters: shared.waiters,
  activeLeases: shared.counters.activeLeases,
  activeBlobs: shared.blobs.size,
  stagingBytes: shared.counters.stagingBytes,
  peakStagingBytes: shared.counters.peakStagingBytes,
  peakRetainedBytes: shared.counters.peakRetainedBytes,
  revokedUrls: shared.counters.revokedUrls,
});

const limitCeiling = (value: number | undefined, fallback: number): number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > fallback ? value : fallback;

interface DeliveryPolicy {
  readonly maxConcurrency: number;
  readonly maxStagingBytes: number;
  readonly maxRetainedBytes: number;
  readonly limits: Required<WorldDeliveryLimits>;
}

const resolveRuntimeLimit = (
  name: string,
  value: number | undefined,
  fallback: number,
  min: number,
): number => {
  const resolved = value === undefined ? fallback : value;
  if (typeof resolved !== 'number' || !Number.isSafeInteger(resolved) || resolved < min) {
    const kind = min === 1 ? 'a positive safe integer' : 'a non-negative safe integer';
    throw new Error(`Invalid world delivery ${name}: expected ${kind}, got ${String(resolved)}`);
  }
  return resolved;
};

const resolveDeliveryPolicy = (options: WorldDeliveryOptions): DeliveryPolicy => ({
  maxConcurrency: resolveRuntimeLimit(
    'maxConcurrency',
    options.maxConcurrency,
    WORLD_DELIVERY_CONCURRENCY,
    1,
  ),
  maxStagingBytes: resolveRuntimeLimit(
    'maxStagingBytes',
    options.maxStagingBytes,
    WORLD_OOO_MAX_BYTES,
    0,
  ),
  maxRetainedBytes: resolveRuntimeLimit(
    'maxRetainedBytes',
    options.maxRetainedBytes,
    WORLD_DELIVERY_MAX_FILE_BYTES,
    0,
  ),
  limits: {
    maxPartBytes: limitCeiling(options.maxPartBytes, WORLD_PART_MAX_BYTES),
    maxFileBytes: limitCeiling(options.maxFileBytes, WORLD_DELIVERY_MAX_FILE_BYTES),
    maxFiles: limitCeiling(options.maxFiles, WORLD_DELIVERY_MAX_FILES),
    maxParts: limitCeiling(options.maxParts, WORLD_DELIVERY_MAX_PARTS),
  },
});

const acquireSharedDelivery = async (
  cacheKey: string,
  deliveryUrl: string,
  options: WorldDeliveryOptions,
  policy: DeliveryPolicy,
): Promise<{ shared: SharedDelivery; loaded: LoadedInventory }> => {
  if (options.signal?.aborted) throw abortError();
  const origin = new URL(deliveryUrl, baseOrigin()).origin;
  const fetchFn = options.fetchFn ?? fetch;
  let shared = sharedDeliveries.get(cacheKey);
  if (!shared) {
    const controller = new AbortController();
    const counters: SharedCounters = {
      fetchCalls: 0,
      activeLeases: 0,
      stagingBytes: 0,
      peakStagingBytes: 0,
      retainedBytes: 0,
      peakRetainedBytes: 0,
      revokedUrls: 0,
    };
    const promise = loadWorldDelivery(
      deliveryUrl,
      {
        fetchFn,
        signal: controller.signal,
        expectedLayout: options.expectedLayout,
        expectedGeneration: options.expectedGeneration,
        ...policy.limits,
      },
      counters,
    ).then((inventory) => {
      const baseDirUrl = new URL('./', deliveryUrl).href;
      const byPath = new Map<string, WorldDeliveryFileRecord>();
      const byCleanUrl = new Map<string, WorldDeliveryFileRecord>();
      for (const entry of inventory.files) {
        byPath.set(entry.path, entry);
        byCleanUrl.set(stripQueryHash(resolveRelativeUrl(baseDirUrl, entry.path), origin), entry);
      }
      return { inventory, baseDirUrl, byPath, byCleanUrl };
    });
    const created: SharedDelivery = {
      controller,
      limit: createLimiter(policy.maxConcurrency),
      origin,
      maxStagingBytes: policy.maxStagingBytes,
      maxRetainedBytes: policy.maxRetainedBytes,
      counters,
      holders: 0,
      waiters: 0,
      promise,
      blobs: new Map(),
      inflightBlobs: new Map(),
      skippedPaths: new Map(),
      disposed: false,
    };
    promise.catch(() => {
      if (sharedDeliveries.get(cacheKey) === created) sharedDeliveries.delete(cacheKey);
    });
    shared = created;
    sharedDeliveries.set(cacheKey, shared);
  }
  const active = shared;
  const releaseIfIdle = (): void => {
    if (active.holders === 0 && active.waiters === 0) releaseSharedDelivery(cacheKey, active);
  };
  const loaded = await waitForShared(active, options.signal, releaseIfIdle, (value) => {
    if (active.disposed || options.signal?.aborted) {
      releaseIfIdle();
      throw abortError();
    }
    try {
      validateWorldDelivery(value.inventory, options);
    } catch (err) {
      releaseIfIdle();
      throw err;
    }
    active.holders += 1;
    return value;
  });
  return { shared: active, loaded };
};

const startInflightBlob = (
  shared: SharedDelivery,
  relPath: string,
  entry: WorldDeliveryFileRecord,
  makeReadCtx: (signal?: AbortSignal) => ReadContext,
): InflightBlob => {
  const controller = new AbortController();
  const created: InflightBlob = {
    controller,
    waiters: 0,
    record: null,
    promise: Promise.resolve({
      url: '',
      size: 0,
      holders: 0,
      inflight: null as never,
      evicted: true,
    }),
  };
  const isStale = (): boolean =>
    controller.signal.aborted ||
    shared.disposed ||
    shared.inflightBlobs.get(relPath) !== created ||
    created.waiters === 0;
  created.promise = (async () => {
    const blob = await readEntryBlob(entry, makeReadCtx(controller.signal));
    if (isStale()) throw abortError();
    if (shared.counters.retainedBytes + entry.size > shared.maxRetainedBytes) {
      throw new Error(`World delivery retained byte budget exceeded: ${relPath}`);
    }
    const blobUrl = URL.createObjectURL(blob);
    if (isStale()) {
      revokeBlobUrl(blobUrl);
      shared.counters.revokedUrls += 1;
      throw abortError();
    }
    const rec: BlobRecord = {
      url: blobUrl,
      size: entry.size,
      holders: 0,
      inflight: created,
      evicted: false,
    };
    created.record = rec;
    trackRetained(shared.counters, entry.size);
    shared.blobs.set(relPath, rec);
    return rec;
  })().finally(() => {
    if (shared.inflightBlobs.get(relPath) === created) shared.inflightBlobs.delete(relPath);
  });
  shared.inflightBlobs.set(relPath, created);
  return created;
};

const collectNeededTexturePaths = (
  buffer: ArrayBufferLike | Uint8Array,
  resourcePath: string,
  baseDirUrl: string,
  origin: string,
  byCleanUrl: ReadonlyMap<string, WorldDeliveryFileRecord>,
  skippedPaths: ReadonlyMap<string, number>,
  isTextureLive?: (uri: string, samplerKey: string) => boolean,
): Set<string> => {
  const needed = new Set<string>();
  for (const [uri, samplerKeys] of extractGlbTextureRefs(buffer)) {
    const resolved = stripQueryHash(new URL(uri, resourcePath || baseDirUrl).href, origin);
    const entry = byCleanUrl.get(resolved);
    if (!entry || skippedPaths.has(entry.path)) continue;
    if (isTextureLive && [...samplerKeys].every((sk) => isTextureLive(uri, sk))) continue;
    needed.add(entry.path);
  }
  return needed;
};

const acquireBufferLeases = async (
  needed: ReadonlySet<string>,
  acquireBlobUrl: WorldDeliveryHandle['acquireBlobUrl'],
  isClosed: () => boolean,
  prepSignal?: AbortSignal,
): Promise<() => void> => {
  if (needed.size === 0) return () => {};
  const localAbort = new AbortController();
  const onParentAbort = (): void => localAbort.abort();
  prepSignal?.addEventListener('abort', onParentAbort, { once: true });
  const leases: WorldDeliveryLease[] = [];
  let cancelled = false;
  const releaseAll = (): void => {
    while (leases.length) leases.pop()!.release();
  };
  try {
    const results = await Promise.allSettled(
      [...needed].map(async (relPath) => {
        const lease = await acquireBlobUrl(relPath, { signal: localAbort.signal });
        if (cancelled || localAbort.signal.aborted || isClosed()) {
          lease.release();
          throw abortError();
        }
        leases.push(lease);
        return lease;
      }),
    );
    const failed = results.find((r) => r.status === 'rejected');
    if (failed) {
      cancelled = true;
      localAbort.abort();
      releaseAll();
      throw failed.reason;
    }
    return releaseAll;
  } finally {
    prepSignal?.removeEventListener('abort', onParentAbort);
  }
};

const bindBlobLease = (
  shared: SharedDelivery,
  activeLeases: Set<() => void>,
  relPath: string,
  rec: BlobRecord,
): WorldDeliveryLease => {
  rec.holders += 1;
  shared.counters.activeLeases += 1;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    activeLeases.delete(release);
    rec.holders -= 1;
    shared.counters.activeLeases -= 1;
    maybeEvictBlob(shared, relPath, rec);
  };
  activeLeases.add(release);
  return { url: rec.url, release };
};

interface HandleCtx {
  readonly shared: SharedDelivery;
  readonly loaded: LoadedInventory;
  readonly fetchFn: typeof fetch;
  readonly activeLeases: Set<() => void>;
  readonly options: WorldDeliveryOptions;
  readonly isClosed: () => boolean;
  readonly makeReadCtx: (signal?: AbortSignal) => ReadContext;
}

const acquireBlobFromShared = (
  ctx: HandleCtx,
  relPath: string,
  opts: { readonly signal?: AbortSignal } = {},
): Promise<WorldDeliveryLease> => {
  if (ctx.isClosed() || ctx.shared.disposed || opts.signal?.aborted) {
    return Promise.reject(abortError());
  }
  const entry = ctx.loaded.byPath.get(relPath);
  if (!entry) return Promise.reject(new Error(`Unknown world delivery file: ${relPath}`));
  const limitBytes = ctx.shared.maxRetainedBytes;
  if (entry.size > limitBytes) {
    return Promise.reject(new Error(`World delivery retained byte budget exceeded: ${relPath}`));
  }
  const live = ctx.shared.blobs.get(relPath);
  if (live && !live.evicted) {
    return Promise.resolve(bindBlobLease(ctx.shared, ctx.activeLeases, relPath, live));
  }
  if (ctx.shared.counters.retainedBytes + entry.size > limitBytes) {
    return Promise.reject(new Error(`World delivery retained byte budget exceeded: ${relPath}`));
  }
  const activeInf =
    ctx.shared.inflightBlobs.get(relPath) ??
    startInflightBlob(ctx.shared, relPath, entry, ctx.makeReadCtx);
  return waitForShared(
    activeInf,
    opts.signal,
    () => {
      if (activeInf.waiters !== 0) return;
      if (ctx.shared.inflightBlobs.get(relPath) === activeInf) {
        ctx.shared.inflightBlobs.delete(relPath);
      }
      activeInf.controller.abort();
      maybeEvictBlob(ctx.shared, relPath, activeInf.record);
    },
    (rec) => {
      if (ctx.isClosed() || ctx.shared.disposed || opts.signal?.aborted) {
        maybeEvictBlob(ctx.shared, relPath, rec);
        throw abortError();
      }
      return bindBlobLease(ctx.shared, ctx.activeLeases, relPath, rec);
    },
  );
};

const createScopedFetch =
  (shared: SharedDelivery, loaded: LoadedInventory, fetchFn: typeof fetch): typeof fetch =>
  async (input, init = {}) => {
    const rawUrl =
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const entry = loaded.byCleanUrl.get(stripQueryHash(rawUrl, shared.origin));
    if (!entry) return fetchFn(input, init);
    const blob = await readEntryBlob(entry, {
      baseDirUrl: loaded.baseDirUrl,
      fetchFn,
      limit: shared.limit,
      counters: shared.counters,
      maxStagingBytes: shared.maxStagingBytes,
      signal: init.signal ?? shared.controller.signal,
    });
    return new Response(blob, {
      status: 200,
      headers: { 'Content-Type': entry.mediaType, 'Content-Length': String(entry.size) },
    });
  };

/**
 * Opens a shared, ref-counted world delivery reader bound to one `delivery.json`
 * generation. Concurrent callers share verified Blob URL leases while keeping
 * holders and waiters separated. Object URLs revoke on final release while the
 * inventory and world-relative reload sources remain durable for subsequent opens.
 */
const createSkippedPathsRegistrar =
  (skippedPaths: Map<string, number>): WorldDeliveryHandle['registerSkippedPaths'] =>
  (relPaths) => {
    for (const rel of relPaths) {
      skippedPaths.set(rel, (skippedPaths.get(rel) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const rel of relPaths) {
        const next = (skippedPaths.get(rel) ?? 0) - 1;
        if (next > 0) skippedPaths.set(rel, next);
        else skippedPaths.delete(rel);
      }
    };
  };

export const openWorldDelivery = async (
  manifestOrDeliveryUrl: string,
  options: WorldDeliveryOptions = {},
): Promise<WorldDeliveryHandle> => {
  const policy = resolveDeliveryPolicy(options);
  if (options.signal?.aborted) throw abortError();
  const deliveryUrl = deliveryUrlFor(manifestOrDeliveryUrl);
  const fetchFn = options.fetchFn ?? fetch;
  const parsedDelivery = new URL(deliveryUrl);
  const cacheKey = JSON.stringify([
    parsedDelivery.origin,
    parsedDelivery.pathname,
    parsedDelivery.search,
    fetchScopeToken(options.fetchFn),
    options.expectedGeneration ?? '',
    options.expectedLayout ?? '',
    String(policy.maxConcurrency),
    String(policy.maxStagingBytes),
    String(policy.maxRetainedBytes),
    policy.limits.maxPartBytes,
    policy.limits.maxFileBytes,
    policy.limits.maxFiles,
    policy.limits.maxParts,
  ]);
  const { shared, loaded } = await acquireSharedDelivery(cacheKey, deliveryUrl, options, policy);
  const { inventory, baseDirUrl, byPath, byCleanUrl } = loaded;
  let closed = false;
  const activeLeases = new Set<() => void>();
  const makeReadCtx = (signal?: AbortSignal): ReadContext => ({
    baseDirUrl,
    fetchFn,
    limit: shared.limit,
    counters: shared.counters,
    maxStagingBytes: shared.maxStagingBytes,
    signal,
  });
  const ctx: HandleCtx = {
    shared,
    loaded,
    fetchFn,
    activeLeases,
    options,
    isClosed: () => closed,
    makeReadCtx,
  };
  const acquireBlobUrl: WorldDeliveryHandle['acquireBlobUrl'] = (relPath, opts) =>
    acquireBlobFromShared(ctx, relPath, opts);
  const readEntryBytes: WorldDeliveryHandle['readEntryBytes'] = (relPath, opts = {}) => {
    if (closed || shared.disposed || opts.signal?.aborted) return Promise.reject(abortError());
    const entry = byPath.get(relPath);
    if (!entry) return Promise.reject(new Error(`Unknown world delivery file: ${relPath}`));
    return readEntryBytesWithContext(entry, makeReadCtx(opts.signal));
  };
  const resolveBlobUrl = (url: string): string => {
    const entry = byCleanUrl.get(stripQueryHash(url, shared.origin));
    const live = entry ? shared.blobs.get(entry.path) : undefined;
    return live && !live.evicted ? live.url : url;
  };
  const prepareBuffer: WorldDeliveryHandle['prepareBuffer'] = async (
    buffer,
    resourcePath,
    prepSignal,
    isTextureLive,
  ) => {
    if (prepSignal?.aborted || closed) throw abortError();
    const needed = collectNeededTexturePaths(
      buffer,
      resourcePath,
      baseDirUrl,
      shared.origin,
      byCleanUrl,
      shared.skippedPaths,
      isTextureLive,
    );
    return acquireBufferLeases(needed, acquireBlobUrl, () => closed, prepSignal);
  };
  const registerSkippedPaths = createSkippedPathsRegistrar(shared.skippedPaths);
  const scopedFetch = (shared.scopedFetch ??= createScopedFetch(shared, loaded, fetchFn));
  const loadGlb: WorldDeliveryHandle['loadGlb'] = (url, opts = {}) => {
    if (!options.loadGlbImpl) {
      throw new Error('openWorldDelivery.loadGlb requires options.loadGlbImpl');
    }
    return options.loadGlbImpl(url, {
      ...opts,
      fetchFn: scopedFetch,
      resolveUrl: resolveBlobUrl,
      prepareBuffer,
    });
  };
  const dispose = (): void => {
    if (closed) return;
    closed = true;
    for (const release of [...activeLeases]) release();
    shared.holders -= 1;
    releaseSharedDelivery(cacheKey, shared);
  };
  return {
    deliveryUrl,
    baseDirUrl,
    inventory,
    acquireBlobUrl,
    readEntryBytes,
    resolveBlobUrl,
    prepareBuffer,
    loadGlb,
    registerSkippedPaths,
    fetchFn: scopedFetch,
    stats: () => snapshotStats(shared),
    dispose,
  };
};

// --- Deterministic zero-dependency STORE ZIP assembler ---

const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i += 1) {
  let c = i;
  for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC32_TABLE[i] = c >>> 0;
}

const crc32Update = (crc: number, bytes: Uint8Array): number => {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
};

interface ZipFileMeta {
  readonly nameBytes: Uint8Array;
  readonly crc: number;
  readonly size: number;
  readonly localOffset: number;
}

const makeLocalZipHeader = (nameBytes: Uint8Array, crc: number, size: number): Uint8Array => {
  const header = new Uint8Array(30 + nameBytes.byteLength);
  const view = new DataView(header.buffer);
  view.setUint32(0, 0x04034b50, true); // Local file header signature
  view.setUint16(4, 20, true); // Version needed to extract
  view.setUint16(6, 0x0800, true); // UTF-8 filename flag
  view.setUint16(8, 0, true); // STORE (uncompressed)
  view.setUint16(10, 0x0000, true); // DOS time 00:00:00
  view.setUint16(12, 0x0021, true); // DOS date 1980-01-01
  view.setUint32(14, crc, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, nameBytes.byteLength, true);
  view.setUint16(28, 0, true);
  header.set(nameBytes, 30);
  return header;
};

const makeCentralDirRecord = (meta: ZipFileMeta): Uint8Array => {
  const rec = new Uint8Array(46 + meta.nameBytes.byteLength);
  const view = new DataView(rec.buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0x0800, true); // UTF-8
  view.setUint16(10, 0, true); // STORE
  view.setUint16(12, 0x0000, true);
  view.setUint16(14, 0x0021, true);
  view.setUint32(16, meta.crc, true);
  view.setUint32(20, meta.size, true);
  view.setUint32(24, meta.size, true);
  view.setUint16(28, meta.nameBytes.byteLength, true);
  view.setUint32(42, meta.localOffset, true);
  rec.set(meta.nameBytes, 46);
  return rec;
};

const makeEndOfCentralDir = (count: number, cdSize: number, cdOffset: number): Uint8Array => {
  const eocd = new Uint8Array(22);
  const view = new DataView(eocd.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, cdSize, true);
  view.setUint32(16, cdOffset, true);
  return eocd;
};

export interface AssembleWorldZipOptions extends WorldDeliveryOptions {
  readonly prefix?: string;
  readonly onProgress?: (fraction: number) => void;
}

/**
 * Streams a deterministic STORE ZIP archive from a verified `delivery.json` inventory
 * with zero external dependencies and fixed UTC DOS timestamp (`1980-01-01 00:00:00`).
 * Every file and multipart slice is SHA-256 verified before entering the archive.
 */
export const assembleWorldZip = async (
  manifestOrDeliveryUrl: string,
  options: AssembleWorldZipOptions = {},
): Promise<{
  readonly inventory: WorldDeliveryManifest;
  readonly blob: Blob;
  readonly chunks: readonly Uint8Array[];
}> => {
  const { onProgress, prefix, ...dlvOpts } = options;
  const delivery = await openWorldDelivery(manifestOrDeliveryUrl, dlvOpts);
  const textEnc = new TextEncoder();
  const archivePrefix = prefix !== undefined ? prefix.replace(/\/+$/u, '') : delivery.inventory.id;
  const totalBytes = delivery.inventory.files.reduce((sum, entry) => sum + entry.size, 0);
  const chunks: Uint8Array[] = [];
  const metas: ZipFileMeta[] = [];
  let doneBytes = 0;
  let offset = 0;
  try {
    for (const entry of delivery.inventory.files) {
      if (options.signal?.aborted) throw abortError();
      const bytes = await delivery.readEntryBytes(entry.path, { signal: options.signal });
      if (options.signal?.aborted) throw abortError();
      const archivePath = archivePrefix ? `${archivePrefix}/${entry.path}` : entry.path;
      const nameBytes = textEnc.encode(archivePath);
      const crc = crc32Update(0, bytes);
      const header = makeLocalZipHeader(nameBytes, crc, bytes.byteLength);
      metas.push({ nameBytes, crc, size: bytes.byteLength, localOffset: offset });
      chunks.push(header, bytes);
      offset += header.byteLength + bytes.byteLength;
      doneBytes += bytes.byteLength;
      if (onProgress && totalBytes > 0) onProgress(doneBytes / totalBytes);
    }
    const cdOffset = offset;
    let cdSize = 0;
    for (const meta of metas) {
      const rec = makeCentralDirRecord(meta);
      chunks.push(rec);
      cdSize += rec.byteLength;
    }
    chunks.push(makeEndOfCentralDir(metas.length, cdSize, cdOffset));
    if (options.signal?.aborted) throw abortError();
    return {
      inventory: delivery.inventory,
      blob: new Blob(chunks as Uint8Array<ArrayBuffer>[], { type: 'application/zip' }),
      chunks,
    };
  } catch (err) {
    chunks.length = 0;
    throw err;
  } finally {
    delivery.dispose();
  }
};

/** Downloads a deterministic verified ZIP built from `delivery.json` in a browser context. */
export const downloadWorldZip = async (
  manifestOrDeliveryUrl: string,
  options: AssembleWorldZipOptions & { readonly filename?: string } = {},
): Promise<void> => {
  const { filename, ...zipOpts } = options;
  const { inventory, blob } = await assembleWorldZip(manifestOrDeliveryUrl, zipOpts);
  if (options.signal?.aborted) throw abortError();
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || `${inventory.id.replaceAll('_', '-')}.zip`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
};
