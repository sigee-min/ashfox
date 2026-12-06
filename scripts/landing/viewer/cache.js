import { LoadingManager } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { prepareAshfoxScene } from '../../../packages/render-core/src/glbPrepare.ts';
import { registerMsftLod } from './msftLod.js';
import { registerSharedTextures } from './sharedTextures.js';

if (typeof Worker !== 'undefined') {
  MeshoptDecoder.useWorkers(Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 4) >> 1)));
}

const MAX_CACHE_ENTRIES = 6;
const bufferCache = new Map();
const inflightFetches = new Map();
const sharedLoader = registerSharedTextures(
  registerMsftLod(new GLTFLoader().setMeshoptDecoder(MeshoptDecoder)),
);

const touchLru = (key, value) => {
  if (bufferCache.has(key)) bufferCache.delete(key);
  bufferCache.set(key, value);
  while (bufferCache.size > MAX_CACHE_ENTRIES) {
    const oldest = bufferCache.keys().next().value;
    bufferCache.delete(oldest);
  }
};

const readWithProgress = async (response, onProgress) => {
  const total = Number(response.headers.get('content-length')) || 0;
  if (!response.body || total <= 0) {
    onProgress?.(0.5);
    const buffer = await response.arrayBuffer();
    onProgress?.(1);
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks = [];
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

const searchOf = (src) => {
  const str = String(src);
  const q = str.indexOf('?');
  if (q < 0) return '';
  const h = str.indexOf('#', q);
  return str.slice(q, h >= 0 ? h : undefined);
};

const resolveResourcePath = (src) => {
  try {
    const url = new URL(src, window.location.href);
    const clean = `${url.origin}${url.pathname}`;
    return clean.slice(0, clean.lastIndexOf('/') + 1);
  } catch {
    return '';
  }
};

export const fetchGlbBuffer = async (src, { onProgress, signal } = {}) => {
  const cached = bufferCache.get(src);
  if (cached) {
    touchLru(src, cached);
    onProgress?.(1);
    return cached;
  }

  let entry = inflightFetches.get(src);
  if (!entry) {
    // The shared download owns its own controller: no single caller's signal can cancel it
    // for the others. It aborts only once every waiting caller has aborted.
    const controller = new AbortController();
    entry = { controller, waiters: 0, promise: null };
    entry.promise = (async () => {
      const response = await fetch(src, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`Failed to fetch GLB (${response.status}): ${src}`);
      }
      const buffer = await readWithProgress(response, onProgress);
      touchLru(src, buffer);
      return buffer;
    })().finally(() => {
      if (inflightFetches.get(src) === entry) inflightFetches.delete(src);
    });
    inflightFetches.set(src, entry);
  } else {
    onProgress?.(0.25);
  }

  const buffer = await waitShared(src, entry, signal);
  onProgress?.(1);
  return buffer;
};

/** Awaits a shared fetch under the caller's own `signal` (per-caller abort). */
const waitShared = (src, entry, signal) => {
  if (signal?.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'));
  entry.waiters += 1;
  return new Promise((resolve, reject) => {
    let done = false;
    const leave = () => {
      if (done) return false;
      done = true;
      entry.waiters -= 1;
      signal?.removeEventListener('abort', onAbort);
      return true;
    };
    const onAbort = () => {
      if (!leave()) return;
      if (entry.waiters === 0) {
        // Nobody waits any more: drop the shared fetch so a later call starts afresh.
        if (inflightFetches.get(src) === entry) inflightFetches.delete(src);
        entry.controller.abort();
      }
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(
      (buffer) => leave() && resolve(buffer),
      (err) => leave() && reject(err),
    );
  });
};

export const loadGlbFromCache = async (src, { onProgress, signal } = {}) => {
  const buffer = await fetchGlbBuffer(src, { onProgress, signal });
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const search = searchOf(src);
  let loader = sharedLoader;
  if (search) {
    const manager = new LoadingManager();
    manager.setURLModifier((url) =>
      /^(blob:|data:)/i.test(url) || url.includes('?') ? url : `${url}${search}`,
    );
    loader = registerSharedTextures(
      registerMsftLod(new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder)),
    );
  }
  const gltf = await loader.parseAsync(buffer.slice(0), resolveResourcePath(src));
  // Every viewer GLB gets the SDK's material interpretation (additive/premul, unlit).
  prepareAshfoxScene(gltf.scene);
  return gltf;
};
