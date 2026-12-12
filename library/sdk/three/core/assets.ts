import * as THREE from 'three';
import type { AshfoxGltfLoaderLike, ThreeGltfLoaderPlugin, ThreeGltfParser } from './adapter';
import { prepareAshfoxTemplate } from './glbPrepare';
import { reconcileSharedTexClones, texTransformSig } from './helpers';
import type { AshfoxHooksDoc, AshfoxInstancedGroup } from './types';

export interface AshfoxTemplate {
  readonly scene: THREE.Object3D;
  readonly animations: readonly THREE.AnimationClip[];
  readonly hooks?: AshfoxHooksDoc;
}

export interface AshfoxInstance {
  readonly template: AshfoxTemplate;
  readonly root: THREE.Object3D;
}

export function cloneAshfoxScene(source: THREE.Object3D): THREE.Object3D {
  const clone = source.clone(true);
  const lookup = new Map<THREE.Object3D, THREE.Object3D>();
  const skinned: [THREE.SkinnedMesh, THREE.SkinnedMesh][] = [];
  const walk = (src: THREE.Object3D, dst: THREE.Object3D): void => {
    lookup.set(src, dst);
    if ((src as THREE.SkinnedMesh).isSkinnedMesh) {
      skinned.push([src as THREE.SkinnedMesh, dst as THREE.SkinnedMesh]);
    }
    for (let i = 0; i < src.children.length; i += 1) walk(src.children[i]!, dst.children[i]!);
  };
  walk(source, clone);
  for (const [src, dst] of skinned) {
    const skeleton = src.skeleton.clone();
    skeleton.bones = src.skeleton.bones.map(
      (bone) => (lookup.get(bone) as THREE.Bone | undefined) ?? bone,
    );
    dst.bind(skeleton, src.bindMatrix);
  }
  return clone;
}

function forEachSceneTexture(root: THREE.Object3D, visit: (tex: THREE.Texture) => void): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      for (const value of Object.values(mat)) {
        if ((value as { isTexture?: boolean } | null)?.isTexture) visit(value as THREE.Texture);
      }
      const extraNorm = (
        mat.userData as { __ashfoxNormalTex?: { isTexture?: boolean } } | undefined
      )?.__ashfoxNormalTex;
      if (extraNorm?.isTexture) visit(extraNorm as THREE.Texture);
    }
  });
}

const DEFAULT_ATLAS_SAMPLER_KEY = '{"magFilter":9729,"minFilter":9987,"wrapS":10497,"wrapT":10497}';

function isLoadedTexture(result: unknown): result is THREE.Texture {
  const tex = result as Partial<THREE.Texture> | null;
  return (
    tex?.isTexture === true &&
    typeof tex.addEventListener === 'function' &&
    typeof tex.removeEventListener === 'function' &&
    typeof tex.dispose === 'function'
  );
}

async function loadTextureUrl(parser: ThreeGltfParser, effUri: string, url: string) {
  const handler = parser.options.manager.getHandler(effUri);
  const loader = handler ?? parser.textureLoader;
  // Handlers and Three's global cache retain ownership of their bitmaps.
  const ownsBitmap =
    !handler && 'isImageBitmapLoader' in parser.textureLoader && !THREE.Cache.enabled;
  const result = await new Promise<unknown>((resolve, reject) =>
    loader.load(url, resolve, undefined, reject),
  );
  if (isLoadedTexture(result)) return result;
  const bitmap = typeof ImageBitmap !== 'undefined' && result instanceof ImageBitmap;
  if (!bitmap && !(typeof HTMLImageElement !== 'undefined' && result instanceof HTMLImageElement)) {
    throw new TypeError('Unsupported terrain texture load result');
  }
  const texture = new THREE.Texture(result);
  texture.needsUpdate = true;
  if (bitmap && ownsBitmap) {
    const close = () => {
      texture.removeEventListener('dispose', close);
      result.close();
    };
    texture.addEventListener('dispose', close);
  }
  return texture;
}

interface SharedTexStore {
  readonly bySource: WeakMap<THREE.Source<unknown>, THREE.Texture>;
  readonly byKey: Map<string, Promise<THREE.Texture>>;
  readonly keyOf: WeakMap<THREE.Texture, string>;
  readonly pathQueries: Map<string, string>;
}

function cacheSharedTexture(store: SharedTexStore, key: string, load: Promise<THREE.Texture>) {
  const evict = (event?: { target: THREE.Texture }) => {
    event?.target.removeEventListener('dispose', evict);
    if (store.byKey.get(key) === pending) store.byKey.delete(key);
  };
  const pending: Promise<THREE.Texture> = load
    .then((tex) => {
      // GLTFParser can resolve a missing image to null despite its declared return type.
      if (!tex) evict();
      else {
        store.keyOf.set(tex, key);
        if (tex.source) store.bySource.set(tex.source, tex);
        tex.addEventListener('dispose', evict);
      }
      return tex;
    })
    .catch((error) => {
      evict();
      throw error;
    });
  store.byKey.set(key, pending);
  return pending;
}

function resolveSharedTexUrl(
  store: SharedTexStore,
  parser: ThreeGltfParser,
  uri: string,
): { readonly effUri: string; readonly rawUrl: string; readonly resolvedUrl: string } {
  const baseDir = parser.options.path ?? '';
  const q = store.pathQueries.get(baseDir);
  const effUri = q && !uri.includes('?') ? `${uri}${q}` : uri;
  const rawUrl = THREE.LoaderUtils.resolveURL(effUri, baseDir);
  const resolvedUrl = parser.options.manager.resolveURL?.(rawUrl) ?? rawUrl;
  return { effUri, rawUrl, resolvedUrl };
}

function loadSharedExtraUri(store: SharedTexStore, parser: ThreeGltfParser, uri: string) {
  const { effUri, resolvedUrl } = resolveSharedTexUrl(store, parser, uri);
  const key = `${resolvedUrl}#${DEFAULT_ATLAS_SAMPLER_KEY}`;
  const existing = store.byKey.get(key);
  if (existing) return existing;
  const load = loadTextureUrl(parser, effUri, resolvedUrl).then((tex) => {
    tex.flipY = false;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    return tex;
  });
  return cacheSharedTexture(store, key, load);
}

async function attachTerrainNormals(
  store: SharedTexStore,
  parser: ThreeGltfParser,
  scene: THREE.Object3D | undefined,
): Promise<void> {
  if (!scene) return;
  const jobs: Promise<void>[] = [];
  scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const ud = mat.userData as {
        ashfoxTerrainArray?: { normalUri?: string };
        __ashfoxNormalTex?: THREE.Texture;
      };
      const uri = ud?.ashfoxTerrainArray?.normalUri;
      if (!uri || (mat as THREE.MeshStandardMaterial).normalMap || ud.__ashfoxNormalTex) continue;
      jobs.push(
        loadSharedExtraUri(store, parser, uri).then((tex) => {
          ud.__ashfoxNormalTex = tex;
        }),
      );
    }
  });
  await Promise.all(jobs);
}

function loadSharedTexture(store: SharedTexStore, parser: ThreeGltfParser, index: number) {
  const json = parser.json as {
    textures?: { source?: number; sampler?: number }[];
    images?: { uri?: string }[];
    samplers?: unknown[];
  };
  const def = json.textures?.[index];
  const source = def?.source;
  const uri = source === undefined ? undefined : json.images?.[source]?.uri;
  if (source === undefined || !uri || uri.startsWith('data:') || uri.startsWith('blob:')) {
    return null;
  }
  const { effUri, rawUrl, resolvedUrl } = resolveSharedTexUrl(store, parser, uri);
  const key = `${resolvedUrl}#${JSON.stringify(
    def?.sampler === undefined ? null : (json.samplers?.[def.sampler] ?? null),
  )}`;
  const hit = store.byKey.get(key);
  if (hit) return hit;
  const imgDef = json.images![source]!;
  const prevUri = imgDef.uri;
  const targetUri = resolvedUrl !== rawUrl ? resolvedUrl : effUri;
  if (targetUri !== prevUri) imgDef.uri = targetUri;
  try {
    const texLoader = parser.options.manager.getHandler(effUri) ?? parser.textureLoader;
    return cacheSharedTexture(store, key, parser.loadTextureImage(index, source, texLoader));
  } finally {
    imgDef.uri = prevUri;
  }
}

function createSharedTextures() {
  const keyOf = new WeakMap<THREE.Texture, string>();
  const bySource = new WeakMap<THREE.Source<unknown>, THREE.Texture>();
  const txSig = new WeakMap<THREE.Texture, string>();
  const refs = new Map<THREE.Texture, number>();
  const pathQueries = new Map<string, string>();
  const owned = new WeakMap<THREE.Object3D, THREE.Texture[]>();
  const store: SharedTexStore = { byKey: new Map(), keyOf, bySource, pathQueries };
  const trackUrlQuery = (url: string): void => {
    const q = url.indexOf('?');
    if (q < 0) return;
    const h = url.indexOf('#', q);
    const query = url.slice(q, h >= 0 ? h : url.length);
    const clean = url.slice(0, q);
    const slash = clean.lastIndexOf('/');
    if (query) pathQueries.set(slash >= 0 ? clean.slice(0, slash + 1) : '', query);
  };
  const plugin = (parser: ThreeGltfParser): ThreeGltfLoaderPlugin => ({
    name: 'ashfox_shared_textures',
    afterRoot: (result): Promise<void> => {
      const scene = result.scene ?? result.scenes?.[0];
      reconcileSharedTexClones(scene, { keyOf, bySource, txSig });
      return attachTerrainNormals(store, parser, scene);
    },
    loadTexture: (index) => loadSharedTexture(store, parser, index),
  });
  const retain = (root: THREE.Object3D): void => {
    const seen = new Set<THREE.Texture>();
    forEachSceneTexture(root, (tex) => {
      if (!keyOf.has(tex)) return;
      seen.add(tex);
      if (!txSig.has(tex)) txSig.set(tex, texTransformSig(tex));
    });
    for (const tex of seen) refs.set(tex, (refs.get(tex) ?? 0) + 1);
    if (seen.size > 0) owned.set(root, [...seen]);
  };
  const release = (root: THREE.Object3D): void => {
    for (const tex of owned.get(root) ?? []) {
      const left = (refs.get(tex) ?? 1) - 1;
      if (left > 0) {
        refs.set(tex, left);
        continue;
      }
      refs.delete(tex);
      tex.dispose();
    }
    owned.delete(root);
  };
  const isShared = (tex: THREE.Texture): boolean => keyOf.has(tex);
  return { plugin, retain, release, trackUrlQuery, isShared };
}

const ashfoxSharedTextures = createSharedTextures();
export const sharedTexturePlugin = ashfoxSharedTextures.plugin;

export function registerSharedTextures<T extends AshfoxGltfLoaderLike>(loader: T): T {
  loader.register?.(ashfoxSharedTextures.plugin);
  return loader;
}

export function trackSharedTextureUrlQuery(url: string): void {
  ashfoxSharedTextures.trackUrlQuery(url);
}

function releaseSceneResources(root: THREE.Object3D): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    geometries.add(mesh.geometry);
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material])
      materials.add(mat);
  });
  forEachSceneTexture(root, (tex) => {
    if (!ashfoxSharedTextures.isShared(tex)) textures.add(tex);
  });
  for (const geom of geometries) geom.dispose();
  for (const tex of textures) tex.dispose();
  ashfoxSharedTextures.release(root);
  for (const mat of materials) mat.dispose();
}

export function createTemplateCache(loader: AshfoxGltfLoaderLike) {
  loader.register?.(ashfoxSharedTextures.plugin);
  const entries = new Map<string, Promise<AshfoxTemplate>>();
  const ready = new Set<AshfoxTemplate>();
  const active = new Set<AshfoxTemplate>();
  const refs = new Map<AshfoxTemplate, number>();
  const waiters = new Map<Promise<AshfoxTemplate>, number>();
  const pendingOf = new Map<AshfoxTemplate, Promise<AshfoxTemplate>>();
  let disposed = false;
  const maybeReclaim = (template: AshfoxTemplate): void => {
    const owner = pendingOf.get(template);
    if (
      !active.has(template) &&
      (refs.get(template) ?? 0) <= 0 &&
      (!owner || !waiters.has(owner)) &&
      ready.delete(template)
    ) {
      refs.delete(template);
      pendingOf.delete(template);
      releaseSceneResources(template.scene);
    }
  };
  const retain = (template: AshfoxTemplate): void => {
    if (!disposed) refs.set(template, (refs.get(template) ?? 0) + 1);
  };
  const release = (template: AshfoxTemplate): void => {
    const next = (refs.get(template) ?? 0) - 1;
    if (next > 0) {
      refs.set(template, next);
      return;
    }
    refs.delete(template);
    maybeReclaim(template);
  };
  const load = (url: string): Promise<AshfoxTemplate> => {
    if (disposed) return Promise.reject(new Error('Ashfox runtime disposed'));
    const hit = entries.get(url);
    if (hit) return hit;
    ashfoxSharedTextures.trackUrlQuery(url);
    const pending = loader.loadAsync(url).then((gltf): AshfoxTemplate => {
      if (disposed) {
        releaseSceneResources(gltf.scene);
        throw new Error('Ashfox runtime disposed');
      }
      prepareAshfoxTemplate(gltf.scene);
      ashfoxSharedTextures.retain(gltf.scene);
      const hooks = (gltf.scene.userData as { ashfox?: { hooks?: AshfoxHooksDoc } } | undefined)
        ?.ashfox?.hooks;
      const template: AshfoxTemplate = { scene: gltf.scene, animations: gltf.animations, hooks };
      ready.add(template);
      pendingOf.set(template, pending);
      if (entries.get(url) === pending) active.add(template);
      return template;
    });
    entries.set(url, pending);
    pending.catch(() => {
      if (entries.get(url) === pending) entries.delete(url);
    });
    return pending;
  };
  const dropWaiter = (pending: Promise<AshfoxTemplate>): void => {
    const left = (waiters.get(pending) ?? 1) - 1;
    if (left > 0) waiters.set(pending, left);
    else waiters.delete(pending);
  };
  const acquire = (url: string): Promise<AshfoxTemplate> => {
    const pending = load(url);
    waiters.set(pending, (waiters.get(pending) ?? 0) + 1);
    return pending.then(
      (template) => {
        dropWaiter(pending);
        if (disposed) throw new Error('Ashfox runtime disposed');
        retain(template);
        return template;
      },
      (err) => {
        dropWaiter(pending);
        throw err;
      },
    );
  };
  const instantiate = async (url: string): Promise<AshfoxInstance> => {
    const template = await acquire(url);
    return { template, root: cloneAshfoxScene(template.scene) };
  };
  const retireEntry = (pending: Promise<AshfoxTemplate> | undefined): void => {
    if (!pending) return;
    void pending.then(
      (tpl) => {
        active.delete(tpl);
        queueMicrotask(() => maybeReclaim(tpl));
      },
      () => {},
    );
  };
  const invalidate = (url?: string): void => {
    if (url !== undefined) {
      const prev = entries.get(url);
      entries.delete(url);
      retireEntry(prev);
      return;
    }
    for (const prev of entries.values()) retireEntry(prev);
    entries.clear();
    active.clear();
    for (const tpl of [...ready]) maybeReclaim(tpl);
  };
  const dispose = (): void => {
    disposed = true;
    for (const template of ready) releaseSceneResources(template.scene);
    ready.clear();
    active.clear();
    refs.clear();
    waiters.clear();
    pendingOf.clear();
    entries.clear();
  };
  return {
    acquire,
    instantiate,
    retain,
    release,
    invalidate,
    dispose,
    size: (): number => entries.size,
  };
}

export type AshfoxTemplateCache = ReturnType<typeof createTemplateCache>;

export const INSTANCE_SCRATCH = {
  matrix: new THREE.Matrix4(),
  world: new THREE.Matrix4(),
  quat: new THREE.Quaternion(),
  euler: new THREE.Euler(),
  pos: new THREE.Vector3(),
  scale: new THREE.Vector3(),
};

export function isSecondaryLod(obj: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur && cur !== root; cur = cur.parent) {
    const m = /_LOD([0-9]+)$/i.exec(cur.name);
    if (m && Number(m[1]) > 0) return true;
  }
  return false;
}

export function createInstancedGroup(
  id: string,
  template: AshfoxTemplate,
  count: number,
  parent: THREE.Object3D,
): AshfoxInstancedGroup {
  const root = new THREE.Group();
  root.name = `${id}_instanced`;
  const meshes: THREE.InstancedMesh[] = [];
  const offsets: THREE.Matrix4[] = [];
  template.scene.updateMatrixWorld(true);
  const toRoot = template.scene.matrixWorld.clone().invert();
  template.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !obj.visible || isSecondaryLod(obj, template.scene)) return;
    const inst = new THREE.InstancedMesh(mesh.geometry, mesh.material, count);
    inst.name = `${mesh.name || id}_instances`;
    meshes.push(inst);
    offsets.push(toRoot.clone().multiply(mesh.matrixWorld));
    root.add(inst);
  });
  const setMatrix = (index: number, matrix: THREE.Matrix4): void => {
    for (let i = 0; i < meshes.length; i += 1) {
      meshes[i]!.setMatrixAt(index, INSTANCE_SCRATCH.world.multiplyMatrices(matrix, offsets[i]!));
    }
  };
  const identity = new THREE.Matrix4();
  for (let i = 0; i < count; i += 1) setMatrix(i, identity);
  parent.add(root);
  return {
    id,
    root,
    meshes,
    count,
    drawCalls: meshes.length,
    setMatrix,
    setTransform(index, position, rotation, scale) {
      const s = INSTANCE_SCRATCH;
      s.pos.set(position[0], position[1], position[2]);
      s.quat.setFromEuler(
        rotation ? s.euler.set(rotation[0], rotation[1], rotation[2]) : s.euler.set(0, 0, 0),
      );
      s.scale.set(scale?.[0] ?? 1, scale?.[1] ?? 1, scale?.[2] ?? 1);
      setMatrix(index, s.matrix.compose(s.pos, s.quat, s.scale));
    },
    commit() {
      for (const mesh of meshes) {
        mesh.instanceMatrix.needsUpdate = true;
        mesh.computeBoundingSphere();
      }
    },
    dispose() {
      root.removeFromParent();
      for (const mesh of meshes) mesh.dispose();
      meshes.length = 0;
    },
  };
}
