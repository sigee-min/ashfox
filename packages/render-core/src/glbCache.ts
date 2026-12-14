import { fetchGlbBuffer } from './glbBuffers';
import { LoadingManager } from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import * as MeshoptModule from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import {
  prepareAshfoxTemplate,
  registerSharedTextures,
  trackSharedTextureUrlQuery,
} from '../../../packages/library/sdk/three/adapters/v185';

type MeshoptDecoderType = Parameters<GLTFLoader['setMeshoptDecoder']>[0] & {
  useWorkers?: (count: number) => void;
};

const meshoptDecoder =
  (MeshoptModule as { MeshoptDecoder?: MeshoptDecoderType }).MeshoptDecoder ?? null;

if (typeof Worker !== 'undefined' && typeof meshoptDecoder?.useWorkers === 'function') {
  const hc = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
  meshoptDecoder.useWorkers(Math.min(4, Math.max(1, hc >> 1)));
}

const sharedLoader = registerSharedTextures(new GLTFLoader().setMeshoptDecoder(meshoptDecoder));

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
