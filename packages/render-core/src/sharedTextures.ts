import * as THREE from 'three';
import type {
  GLTFLoader,
  GLTFLoaderPlugin,
  GLTFParser,
} from 'three/examples/jsm/loaders/GLTFLoader.js';

interface SharedTextureRef {
  readonly key: string;
  readonly source: number;
  readonly uri: string;
  readonly resolvedUrl: string;
}

interface GltfJsonShape {
  readonly textures?: readonly { readonly source?: number; readonly sampler?: number }[];
  readonly images?: ({ uri?: string } | undefined)[];
  readonly samplers?: readonly unknown[];
}

const sharedTextures = new Map<string, Promise<THREE.Texture>>();

const resolveTextureRef = (parser: GLTFParser, textureIndex: number): SharedTextureRef | null => {
  const json = parser.json as GltfJsonShape;
  const def = json.textures?.[textureIndex];
  const source = def?.source;
  const uri = source === undefined ? undefined : json.images?.[source]?.uri;
  if (source === undefined || !uri || uri.startsWith('data:')) return null;
  const sampler = def?.sampler === undefined ? null : (json.samplers?.[def.sampler] ?? null);
  const rawUrl = THREE.LoaderUtils.resolveURL(uri, parser.options.path ?? '');
  const resolvedUrl = parser.options.manager?.resolveURL
    ? parser.options.manager.resolveURL(rawUrl)
    : rawUrl;
  return { key: `${resolvedUrl}#${JSON.stringify(sampler)}`, source, uri, resolvedUrl };
};

const fetchSharedTexture = (
  parser: GLTFParser,
  textureIndex: number,
  ref: SharedTextureRef,
): Promise<THREE.Texture> => {
  const loader = parser.options.manager.getHandler(ref.uri) ?? parser.textureLoader;
  const json = parser.json as GltfJsonShape;
  const imgDef = json.images?.[ref.source];
  if (imgDef && ref.resolvedUrl !== ref.uri) imgDef.uri = ref.resolvedUrl;
  let pending: Promise<THREE.Texture>;
  try {
    pending = parser.loadTextureImage(textureIndex, ref.source, loader).then((texture) => {
      if (!texture) {
        if (sharedTextures.get(ref.key) === pending) sharedTextures.delete(ref.key);
        return texture;
      }
      texture.addEventListener('dispose', () => {
        if (sharedTextures.get(ref.key) === pending) sharedTextures.delete(ref.key);
      });
      return texture;
    });
  } finally {
    if (imgDef) imgDef.uri = ref.uri;
  }
  sharedTextures.set(ref.key, pending);
  return pending;
};

/**
 * GLTFLoader plugin that shares textures whose images are external URIs across parses
 * (including `?v=<hash>` cache-busting query propagation and dispose eviction).
 */
export const sharedTexturePlugin = (parser: GLTFParser): GLTFLoaderPlugin => ({
  name: 'ashfox_shared_textures',
  loadTexture(textureIndex: number): Promise<THREE.Texture> | null {
    const ref = resolveTextureRef(parser, textureIndex);
    if (!ref) return null;
    const hit = sharedTextures.get(ref.key);
    if (hit) return hit;
    return fetchSharedTexture(parser, textureIndex, ref);
  },
});

/** Registers {@link sharedTexturePlugin} on a GLTFLoader and returns it. */
export const registerSharedTextures = <T extends GLTFLoader>(loader: T): T => {
  loader.register(sharedTexturePlugin);
  return loader;
};
