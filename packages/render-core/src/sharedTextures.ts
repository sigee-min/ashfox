import * as THREE from 'three';
import type {
  GLTF,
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

const DEFAULT_ATLAS_SAMPLER_KEY = '{"magFilter":9729,"minFilter":9987,"wrapS":10497,"wrapT":10497}';
const sharedTextures = new Map<string, Promise<THREE.Texture>>();
const sharedNormalTextures = new Map<string, Promise<THREE.Texture | null>>();

const resolveManagerUrl = (parser: GLTFParser, uri: string): string => {
  const rawUrl = THREE.LoaderUtils.resolveURL(uri, parser.options.path ?? '');
  return parser.options.manager?.resolveURL ? parser.options.manager.resolveURL(rawUrl) : rawUrl;
};

const resolveTextureRef = (parser: GLTFParser, textureIndex: number): SharedTextureRef | null => {
  const json = parser.json as GltfJsonShape;
  const def = json.textures?.[textureIndex];
  const source = def?.source;
  const uri = source === undefined ? undefined : json.images?.[source]?.uri;
  if (source === undefined || !uri || uri.startsWith('data:')) return null;
  const sampler = def?.sampler === undefined ? null : (json.samplers?.[def.sampler] ?? null);
  const resolvedUrl = resolveManagerUrl(parser, uri);
  return { key: `${resolvedUrl}#${JSON.stringify(sampler)}`, source, uri, resolvedUrl };
};

const loadNormalUri = (parser: GLTFParser, uri: string): Promise<THREE.Texture | null> => {
  const resolvedUrl = resolveManagerUrl(parser, uri);
  const key = `${resolvedUrl}#${DEFAULT_ATLAS_SAMPLER_KEY}`;
  const hit = sharedNormalTextures.get(key);
  if (hit) return hit;
  const texLoader = (parser.options.manager.getHandler(uri) ??
    parser.textureLoader) as THREE.TextureLoader;
  const pending = new Promise<THREE.Texture | null>((resolve) => {
    texLoader.load(
      resolvedUrl,
      (tex) => {
        tex.flipY = false;
        tex.wrapS = THREE.RepeatWrapping;
        tex.wrapT = THREE.RepeatWrapping;
        tex.addEventListener('dispose', () => {
          if (sharedNormalTextures.get(key) === pending) sharedNormalTextures.delete(key);
        });
        resolve(tex);
      },
      undefined,
      () => {
        if (sharedNormalTextures.get(key) === pending) sharedNormalTextures.delete(key);
        resolve(null);
      },
    );
  });
  sharedNormalTextures.set(key, pending);
  return pending;
};

const attachMaterialNormal = (
  parser: GLTFParser,
  mat: THREE.Material,
  jobs: Promise<void>[],
): void => {
  const ud = mat.userData as {
    ashfoxTerrainArray?: { normalUri?: string };
    __ashfoxNormalTex?: THREE.Texture;
  };
  const uri = ud?.ashfoxTerrainArray?.normalUri;
  if (!uri || (mat as THREE.MeshStandardMaterial).normalMap || ud.__ashfoxNormalTex) return;
  jobs.push(
    loadNormalUri(parser, uri).then((tex) => {
      if (tex) ud.__ashfoxNormalTex = tex;
    }),
  );
};

const attachTerrainNormals = async (
  parser: GLTFParser,
  scene: THREE.Object3D | undefined,
): Promise<void> => {
  if (!scene) return;
  const jobs: Promise<void>[] = [];
  scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) attachMaterialNormal(parser, mat, jobs);
  });
  await Promise.all(jobs);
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
 * (including `?v=<hash>` cache-busting query propagation, `normalUri` attachment, and dispose eviction).
 */
export const sharedTexturePlugin = (parser: GLTFParser): GLTFLoaderPlugin => ({
  name: 'ashfox_shared_textures',
  afterRoot: (result: GLTF): Promise<void> =>
    attachTerrainNormals(parser, result.scene ?? result.scenes?.[0]),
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
