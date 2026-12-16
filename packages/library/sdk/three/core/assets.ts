import * as THREE from 'three';
import type { AshfoxGltfLoaderLike, ThreeGltfLoaderPlugin, ThreeGltfParser } from './adapter';
import { prepareAshfoxTemplate } from './glbPrepare';
import { reconcileSharedTexClones, texSamplerSig, texTransformSig } from './helpers';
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
      for (const value of Object.values(mat)) if (isLoadedTexture(value)) visit(value);
      const normal: unknown = mat.userData?.__ashfoxNormalTex;
      if (isLoadedTexture(normal)) visit(normal);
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

interface SharedTexture {
  readonly pending: Promise<THREE.Texture>;
  refs: number;
  texture?: THREE.Texture;
}

interface SharedTexStore {
  readonly claims: Set<SharedTexture>;
  readonly bySource: WeakMap<THREE.Source<unknown>, Map<string, THREE.Texture>>;
  readonly byKey: Map<string, SharedTexture>;
  readonly keyOf: WeakMap<THREE.Texture, string>;
  readonly pathQueries: Map<string, string>;
}

function disposeUnused(entry: SharedTexture) {
  if (!entry.refs) entry.texture?.dispose();
}

function releaseClaims(claims: Set<SharedTexture>) {
  for (const entry of claims) {
    entry.refs--;
    disposeUnused(entry);
  }
  claims.clear();
}

function claimTexture(store: SharedTexStore, key: string, load: () => Promise<THREE.Texture>) {
  const entry = store.byKey.get(key) ?? cacheSharedTexture(store, key, load());
  if (!store.claims.has(entry)) entry.refs++;
  store.claims.add(entry);
  return entry.pending;
}

function cacheSharedTexture(store: SharedTexStore, key: string, pending: Promise<THREE.Texture>) {
  const { byKey, keyOf, bySource } = store;
  const evict = (event?: { target: THREE.Texture }) => {
    const tex = event?.target;
    tex?.removeEventListener('dispose', evict);
    if (tex?.source) {
      const bucket = bySource.get(tex.source);
      const sig = texSamplerSig(tex);
      if (bucket?.get(sig) === tex) {
        bucket.delete(sig);
        if (bucket.size === 0) bySource.delete(tex.source);
      }
    }
    if (byKey.get(key) === entry) byKey.delete(key);
  };
  const loaded = (tex: THREE.Texture) => {
    if (!tex) {
      evict();
      return tex;
    }
    entry.texture = tex;
    keyOf.set(tex, key);
    if (tex.source) {
      let bucket = bySource.get(tex.source);
      if (!bucket) {
        bucket = new Map();
        bySource.set(tex.source, bucket);
      }
      bucket.set(texSamplerSig(tex), tex);
    }
    tex.addEventListener('dispose', evict);
    disposeUnused(entry);
    return tex;
  };
  const entry: SharedTexture = { pending: pending.then(loaded), refs: 0 };
  void entry.pending.catch(() => evict());
  byKey.set(key, entry);
  return entry;
}

function resolveSharedTexUrl(store: SharedTexStore, parser: ThreeGltfParser, uri: string) {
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
  return claimTexture(store, key, async () => {
    const tex = await loadTextureUrl(parser, effUri, resolvedUrl);
    tex.flipY = false;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    return tex;
  });
}

async function attachTerrainNormals(
  store: SharedTexStore,
  parser: ThreeGltfParser,
  scene: THREE.Object3D,
): Promise<void> {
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
  return claimTexture(store, key, () => {
    const imgDef = json.images![source]!;
    const prevUri = imgDef.uri;
    const targetUri = resolvedUrl !== rawUrl ? resolvedUrl : effUri;
    if (targetUri !== prevUri) imgDef.uri = targetUri;
    try {
      const texLoader = parser.options.manager.getHandler(effUri) ?? parser.textureLoader;
      return parser.loadTextureImage(index, source, texLoader);
    } finally {
      imgDef.uri = prevUri;
    }
  });
}

function createSharedTextures() {
  const keyOf = new WeakMap<THREE.Texture, string>();
  const bySource = new WeakMap<THREE.Source<unknown>, Map<string, THREE.Texture>>();
  const txSig = new WeakMap<THREE.Texture, string>();
  const byKey = new Map<string, SharedTexture>();
  const pathQueries = new Map<string, string>();
  const owned = new WeakMap<THREE.Object3D, Set<SharedTexture>>();
  const trackUrlQuery = (url: string): void => {
    const q = url.indexOf('?');
    if (q < 0) return;
    const base = url.slice(0, url.lastIndexOf('/', q) + 1);
    pathQueries.set(base, url.slice(q).split('#', 1)[0]!);
  };
  const plugin = (parser: ThreeGltfParser): ThreeGltfLoaderPlugin => {
    const claims = new Set<SharedTexture>();
    const store = { byKey, keyOf, bySource, pathQueries, claims };
    // Geometry and other dependencies can fail before afterRoot runs.
    const parse = parser.parse.bind(parser);
    let failed = false;
    parser.parse = (done, fail) =>
      parse(done, (error) => {
        failed = true;
        releaseClaims(claims);
        if (!fail) throw error;
        fail(error);
      });
    return {
      name: 'ashfox_shared_textures',
      afterRoot: async (result) => {
        const scene = result.scene ?? result.scenes?.[0];
        if (!scene) return releaseClaims(claims);
        reconcileSharedTexClones(scene, { keyOf, bySource, txSig });
        await attachTerrainNormals(store, parser, scene);
        owned.set(scene, claims);
      },
      loadTexture: (index) => (failed ? null : loadSharedTexture(store, parser, index)),
    };
  };
  const recordTransforms = (root: THREE.Object3D): void => {
    forEachSceneTexture(root, (tex) => {
      if (keyOf.has(tex) && !txSig.has(tex)) txSig.set(tex, texTransformSig(tex));
    });
  };
  const release = (root: THREE.Object3D) => releaseClaims(owned.get(root) ?? new Set());
  const isShared = (tex: THREE.Texture): boolean => keyOf.has(tex);
  const hasSharedSource = (tex: THREE.Texture): boolean =>
    Boolean(tex.source && bySource.has(tex.source));
  return { plugin, recordTransforms, release, trackUrlQuery, isShared, hasSharedSource };
}

const ashfoxSharedTextures = createSharedTextures();
export const sharedTexturePlugin = ashfoxSharedTextures.plugin;

export function isSharedTexture(tex: THREE.Texture): boolean {
  return ashfoxSharedTextures.isShared(tex);
}

export function hasSharedTextureSource(tex: THREE.Texture): boolean {
  return ashfoxSharedTextures.hasSharedSource(tex);
}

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
  const resolved = new Map<Promise<AshfoxTemplate>, AshfoxTemplate>();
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
      if (owner) resolved.delete(owner);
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
      ashfoxSharedTextures.recordTransforms(gltf.scene);
      const hooks = (gltf.scene.userData as { ashfox?: { hooks?: AshfoxHooksDoc } } | undefined)
        ?.ashfox?.hooks;
      const template: AshfoxTemplate = { scene: gltf.scene, animations: gltf.animations, hooks };
      ready.add(template);
      pendingOf.set(template, pending);
      resolved.set(pending, template);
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
    const settled = resolved.get(pending);
    if (settled) {
      active.delete(settled);
      maybeReclaim(settled);
      return;
    }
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
    resolved.clear();
    entries.clear();
  };
  return { acquire, instantiate, retain, release, invalidate, dispose, size: () => entries.size };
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
