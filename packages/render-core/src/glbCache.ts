import { LoadingManager } from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { prepareAshfoxTemplate } from '../../../library/sdk/three/v185/glbPrepare';
import {
  registerSharedTextures,
  trackSharedTextureUrlQuery,
} from '../../../library/sdk/three/v185/assets';

type MeshoptDecoderType = Parameters<GLTFLoader['setMeshoptDecoder']>[0] & {
  useWorkers?: (count: number) => void;
};

const meshoptDecoder =
  (MeshoptModule as { MeshoptDecoder?: MeshoptDecoderType }).MeshoptDecoder ?? null;

if (typeof Worker !== 'undefined' && typeof meshoptDecoder?.useWorkers === 'function') {
  const hc = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  meshoptDecoder.useWorkers(Math.min(4, Math.max(1, hc >> 1)));
}

export const MAX_CACHE_BYTES = 64 * 1024 * 1024;

interface InflightEntry {
  readonly controller: AbortController;
  waiters: number;
  promise: Promise<ArrayBuffer>;
}

const bufferCache = new Map<string, ArrayBuffer>();
const inflightFetches = new Map<string, InflightEntry>();
let totalCacheBytes = 0;

const sharedLoader = registerSharedTextures(new GLTFLoader().setMeshoptDecoder(meshoptDecoder));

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

/** Returns byte-budgeted GLB LRU cache entry count, byte usage, and ceiling. */
export const getGlbCacheStats = (): {
  readonly entries: number;
  readonly bytes: number;
  readonly maxBytes: number;
} => ({
  entries: bufferCache.size,
  bytes: totalCacheBytes,
  maxBytes: MAX_CACHE_BYTES,
});

/** Clears cached GLB ArrayBuffers and resets byte accounting. */
export const clearGlbCache = (): void => {
  bufferCache.clear();
  totalCacheBytes = 0;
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

const searchOf = (src: string): string => {
  const str = String(src);
  const q = str.indexOf('?');
  if (q < 0) return '';
  const h = str.indexOf('#', q);
  return str.slice(q, h >= 0 ? h : undefined);
};

const resolveResourcePath = (src: string): string => {
  try {
    const href = typeof window !== 'undefined' ? window.location.href : 'http://127.0.0.1/';
    const url = new URL(src, href);
    const clean = `${url.origin}${url.pathname}`;
    return clean.slice(0, clean.lastIndexOf('/') + 1);
  } catch {
    return '';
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
  }: { readonly onProgress?: (p: number) => void; readonly signal?: AbortSignal } = {},
): Promise<ArrayBuffer> => {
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

const createScopedLoader = (search: string): GLTFLoader => {
  if (!search) return sharedLoader;
  const manager = new LoadingManager();
  manager.setURLModifier((url) =>
    /^(blob:|data:)/i.test(url) || url.includes('?') ? url : `${url}${search}`,
  );
  return registerSharedTextures(new GLTFLoader(manager).setMeshoptDecoder(meshoptDecoder));
};

/** Parses a cached GLB zero-copy with shared textures, Meshopt workers, and scene prep. */
export const loadGlbFromCache = async (
  src: string,
  {
    onProgress,
    signal,
  }: { readonly onProgress?: (p: number) => void; readonly signal?: AbortSignal } = {},
): Promise<GLTF> => {
  trackSharedTextureUrlQuery(src);
  const buffer = await fetchGlbBuffer(src, { onProgress, signal });
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const gltf = await createScopedLoader(searchOf(src)).parseAsync(buffer, resolveResourcePath(src));
  prepareAshfoxTemplate(gltf.scene);
  return gltf;
};
