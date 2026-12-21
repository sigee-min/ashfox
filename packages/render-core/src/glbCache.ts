import { acquireGlbBuffer } from './glbBuffers';
import { LoadingManager } from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { attachMeshoptDecoder } from './meshoptDecoder';
import {
  prepareAshfoxTemplate,
  registerSharedTextures,
  trackSharedTextureUrlQuery,
} from '../../../packages/library/sdk/three/adapters/v185';

const sharedLoader = registerSharedTextures(new GLTFLoader());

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

const createScopedLoader = (search: string, resolveUrl?: (url: string) => string): GLTFLoader => {
  if (!search && !resolveUrl) return sharedLoader;
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    const mapped = resolveUrl ? resolveUrl(url) : url;
    if (mapped !== url) return mapped;
    return /^(blob:|data:)/i.test(url) || url.includes('?') ? url : `${url}${search}`;
  });
  return registerSharedTextures(new GLTFLoader(manager));
};

/** Parses a cached GLB zero-copy with shared textures, Meshopt workers, and scene prep. */
export const loadGlbFromCache = async (
  src: string,
  {
    onProgress,
    signal,
    fetchFn,
    resolveUrl,
    prepareBuffer,
  }: {
    readonly onProgress?: (p: number) => void;
    readonly signal?: AbortSignal;
    readonly fetchFn?: typeof fetch;
    readonly resolveUrl?: (url: string) => string;
    readonly prepareBuffer?: (
      buffer: ArrayBuffer,
      resourcePath: string,
      signal?: AbortSignal,
    ) => Promise<(() => void) | void>;
  } = {},
): Promise<GLTF> => {
  trackSharedTextureUrlQuery(src);
  const { buffer, release: releaseBuffer } = await acquireGlbBuffer(src, {
    onProgress,
    signal,
    fetchFn,
  });
  let releasePrepared: (() => void) | undefined;
  try {
    const resourcePath = resolveResourcePath(src);
    if (prepareBuffer) {
      const cleanup = await prepareBuffer(buffer, resourcePath, signal);
      if (typeof cleanup === 'function') releasePrepared = cleanup;
    }
    const loader = await attachMeshoptDecoder(createScopedLoader(searchOf(src), resolveUrl));
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const gltf = await loader.parseAsync(buffer, resourcePath);
    prepareAshfoxTemplate(gltf.scene);
    return gltf;
  } finally {
    releasePrepared?.();
    releaseBuffer();
  }
};
