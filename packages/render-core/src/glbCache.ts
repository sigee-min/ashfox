import { acquireGlbBuffer } from './glbBuffers';
import { LoadingManager, type Object3D, type Texture } from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { attachMeshoptDecoder } from './meshoptDecoder';
import {
  getSharedTextureKey,
  isSharedTexture,
  prepareAshfoxTemplate,
  registerSharedTextures,
  sharedTextureKey,
} from '../../../packages/library/sdk/three/adapters/v185';

const sharedLoader = registerSharedTextures(new GLTFLoader());
const liveSharedTexKeys = new Map<string, number>();
const trackedSharedTex = new WeakSet<Texture>();

const registerLiveTexture = (value: unknown): void => {
  if (!value || typeof value !== 'object' || !('isTexture' in value)) return;
  const tex = value as Texture;
  if (!tex.isTexture || !isSharedTexture(tex) || trackedSharedTex.has(tex)) return;
  const key = getSharedTextureKey(tex);
  if (!key) return;
  trackedSharedTex.add(tex);
  liveSharedTexKeys.set(key, (liveSharedTexKeys.get(key) ?? 0) + 1);
  const onDispose = (): void => {
    tex.removeEventListener('dispose', onDispose);
    const next = (liveSharedTexKeys.get(key) ?? 1) - 1;
    if (next > 0) liveSharedTexKeys.set(key, next);
    else liveSharedTexKeys.delete(key);
  };
  tex.addEventListener('dispose', onDispose);
};

const trackLiveSharedTextures = (root: Object3D): void => {
  root.traverse((obj) => {
    const mesh = obj as { isMesh?: boolean; material?: unknown };
    if (!mesh.isMesh || !mesh.material) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) {
      for (const value of Object.values(mat)) registerLiveTexture(value);
      registerLiveTexture(
        (mat as { userData?: { __ashfoxNormalTex?: unknown } }).userData?.__ashfoxNormalTex,
      );
    }
  });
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

const createScopedLoader = (
  search: string,
  resolveUrl?: (url: string) => string,
  fetchFn?: typeof fetch,
  skipTextureUrls?: readonly string[],
): GLTFLoader => {
  if (!search && !resolveUrl && !fetchFn && !skipTextureUrls?.length) return sharedLoader;
  const manager = new LoadingManager();
  manager.setURLModifier((url) => {
    const mapped = resolveUrl ? resolveUrl(url) : url;
    if (mapped !== url) return mapped;
    return /^(blob:|data:)/i.test(url) || url.includes('?') ? url : `${url}${search}`;
  });
  return registerSharedTextures(new GLTFLoader(manager), {
    fetchFn,
    query: search,
    skipTextureUrls,
  });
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
    skipTextureUrls,
  }: {
    readonly onProgress?: (p: number) => void;
    readonly signal?: AbortSignal;
    readonly fetchFn?: typeof fetch;
    readonly resolveUrl?: (url: string) => string;
    readonly skipTextureUrls?: readonly string[];
    readonly prepareBuffer?: (
      buffer: ArrayBuffer,
      resourcePath: string,
      signal?: AbortSignal,
      isTextureLive?: (uri: string, samplerKey: string) => boolean,
      skipTextureUrls?: readonly string[],
    ) => Promise<(() => void) | void>;
  } = {},
): Promise<GLTF> => {
  const search = searchOf(src);
  const resourcePath = resolveResourcePath(src);
  const { buffer, release: releaseBuffer } = await acquireGlbBuffer(src, {
    onProgress,
    signal,
    fetchFn,
  });
  let releasePrepared: (() => void) | undefined;
  try {
    if (prepareBuffer) {
      const isTextureLive = (uri: string, samplerKey: string): boolean => {
        const effUri = search && !uri.includes('?') ? `${uri}${search}` : uri;
        try {
          return liveSharedTexKeys.has(
            sharedTextureKey(new URL(effUri, resourcePath).href, samplerKey, fetchFn),
          );
        } catch {
          return false;
        }
      };
      const cleanup = await prepareBuffer(
        buffer,
        resourcePath,
        signal,
        isTextureLive,
        skipTextureUrls,
      );
      if (typeof cleanup === 'function') releasePrepared = cleanup;
    }
    const loader = await attachMeshoptDecoder(
      createScopedLoader(search, resolveUrl, fetchFn, skipTextureUrls),
    );
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const gltf = await loader.parseAsync(buffer, resourcePath);
    trackLiveSharedTextures(gltf.scene);
    prepareAshfoxTemplate(gltf.scene);
    return gltf;
  } finally {
    releasePrepared?.();
    releaseBuffer();
  }
};
