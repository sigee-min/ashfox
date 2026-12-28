import { acquireGlbBuffer } from './glbBuffers';
import { LoadingManager } from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { attachMeshoptDecoder } from './meshoptDecoder';
import {
  prepareAshfoxTemplate,
  registerSharedTextures,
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

const createScopedLoader = (search: string): GLTFLoader => {
  if (!search) return sharedLoader;
  const manager = new LoadingManager();
  manager.setURLModifier((url) =>
    /^(blob:|data:)/i.test(url) || url.includes('?') ? url : `${url}${search}`,
  );
  return registerSharedTextures(new GLTFLoader(manager), { query: search });
};

/** Parses a cached GLB zero-copy with shared textures, Meshopt workers, and scene prep. */
export const loadGlbFromCache = async (
  src: string,
  {
    onProgress,
    signal,
  }: {
    readonly onProgress?: (p: number) => void;
    readonly signal?: AbortSignal;
  } = {},
): Promise<GLTF> => {
  const search = searchOf(src);
  const resourcePath = resolveResourcePath(src);
  const { buffer, release: releaseBuffer } = await acquireGlbBuffer(src, {
    onProgress,
    signal,
  });
  try {
    const loader = await attachMeshoptDecoder(createScopedLoader(search));
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const gltf = await loader.parseAsync(buffer, resourcePath);
    prepareAshfoxTemplate(gltf.scene);
    return gltf;
  } finally {
    releaseBuffer();
  }
};
