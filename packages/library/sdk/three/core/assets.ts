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

interface OwnedBitmapState {
  readonly bitmap: ImageBitmap;
  users: number;
  closed: boolean;
}

export interface OwnedBitmapReloadDescriptor {
  readonly key: string;
  readonly url: string;
  readonly version: string;
  readonly width?: number;
  readonly height?: number;
  readonly reload: () => Promise<ImageBitmap | null>;
}

const ownedBitmaps = new WeakMap<object, OwnedBitmapState>();
const detachBitmapCallbacks = new WeakMap<THREE.Texture, () => void>();
const textureReloadDescriptors = new WeakMap<THREE.Texture, OwnedBitmapReloadDescriptor>();
interface InflightReloadEntry {
  readonly promise: Promise<ImageBitmap | null>;
  waiters: number;
  released: boolean;
}

const inflightBitmapReloads = new Map<string, InflightReloadEntry>();

function isImageBitmapLike(value: unknown): value is ImageBitmap {
  return typeof ImageBitmap !== 'undefined' && value instanceof ImageBitmap;
}

function registerOwnedBitmap(bitmap: ImageBitmap): OwnedBitmapState {
  const existing = ownedBitmaps.get(bitmap);
  if (existing) {
    existing.users += 1;
    return existing;
  }
  const state: OwnedBitmapState = { bitmap, users: 1, closed: false };
  ownedBitmaps.set(bitmap, state);
  return state;
}

export function isOwnedBitmap(img: unknown): img is ImageBitmap {
  return typeof img === 'object' && img !== null && ownedBitmaps.has(img);
}

export function retainOwnedBitmap(img: unknown): boolean {
  if (typeof img !== 'object' || img === null) return false;
  const state = ownedBitmaps.get(img);
  if (!state || state.closed) return false;
  state.users += 1;
  return true;
}

export function releaseOwnedBitmap(img: unknown): void {
  if (typeof img !== 'object' || img === null) return;
  const state = ownedBitmaps.get(img);
  if (!state || state.closed) return;
  state.users -= 1;
  if (state.users > 0) return;
  state.closed = true;
  ownedBitmaps.delete(state.bitmap);
  state.bitmap.close();
}

function attachOwnedBitmapToTexture(tex: THREE.Texture, bitmap: ImageBitmap): void {
  detachBitmapCallbacks.get(tex)?.();
  registerOwnedBitmap(bitmap);
  let detached = false;
  const close = () => {
    if (detached) return;
    detached = true;
    detachBitmapCallbacks.delete(tex);
    tex.removeEventListener('dispose', close);
    releaseOwnedBitmap(bitmap);
  };
  detachBitmapCallbacks.set(tex, close);
  tex.addEventListener('dispose', close);
}

export function getTextureReloadDescriptor(
  tex: THREE.Texture,
): OwnedBitmapReloadDescriptor | undefined {
  return textureReloadDescriptors.get(tex);
}

export function releaseTextureImageAfterUpload(tex: THREE.Texture): boolean {
  const detach = detachBitmapCallbacks.get(tex);
  const desc = textureReloadDescriptors.get(tex);
  if (!detach || !desc) return false;
  const img = tex.image as { width?: number; height?: number } | null;
  if (img?.width && img?.height && (!desc.width || !desc.height)) {
    textureReloadDescriptors.set(tex, {
      ...desc,
      width: img.width,
      height: img.height,
    });
  }
  tex.image = null;
  detach();
  return true;
}

async function fetchReloadBitmap(url: string): Promise<ImageBitmap | null> {
  if (typeof fetch !== 'function' || typeof createImageBitmap !== 'function') return null;
  const res = await fetch(url);
  if (!res.ok) return null;
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob, {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  registerOwnedBitmap(bitmap);
  return bitmap;
}

/** Coalesces concurrent reloads for the same versioned descriptor; caller receives a retained bitmap. */
export async function reloadTextureSource(
  desc: OwnedBitmapReloadDescriptor,
): Promise<ImageBitmap | null> {
  let entry = inflightBitmapReloads.get(desc.key);
  if (!entry) {
    entry = {
      promise: desc.reload(),
      waiters: 0,
      released: false,
    };
    const created = entry;
    void created.promise.then(
      () => {
        if (inflightBitmapReloads.get(desc.key) === created) {
          inflightBitmapReloads.delete(desc.key);
        }
      },
      () => {
        if (inflightBitmapReloads.get(desc.key) === created) {
          inflightBitmapReloads.delete(desc.key);
        }
      },
    );
    inflightBitmapReloads.set(desc.key, entry);
  }
  entry.waiters += 1;
  let shared: ImageBitmap | null = null;
  try {
    shared = await entry.promise;
    if (shared && !retainOwnedBitmap(shared)) return null;
    return shared;
  } finally {
    entry.waiters -= 1;
    if (entry.waiters === 0 && !entry.released) {
      entry.released = true;
      if (inflightBitmapReloads.get(desc.key) === entry) {
        inflightBitmapReloads.delete(desc.key);
      }
      if (shared) releaseOwnedBitmap(shared);
      else
        void entry.promise.then(
          (bmp) => bmp && releaseOwnedBitmap(bmp),
          () => {},
        );
    }
  }
}

function createBitmapReloadDescriptor(
  key: string,
  url: string,
  version: string,
): OwnedBitmapReloadDescriptor {
  return {
    key,
    url,
    version,
    reload: () => fetchReloadBitmap(url),
  };
}

function canonicalSamplerKey(
  sampler:
    { magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number } | null | undefined,
): string {
  return JSON.stringify({
    magFilter: sampler?.magFilter ?? 9729,
    minFilter: sampler?.minFilter ?? 9987,
    wrapS: sampler?.wrapS ?? 10497,
    wrapT: sampler?.wrapT ?? 10497,
  });
}

function configureLosslessImageBitmapLoader(loader: unknown): void {
  if (
    loader &&
    typeof loader === 'object' &&
    'isImageBitmapLoader' in loader &&
    'setOptions' in loader &&
    typeof (loader as { setOptions?: unknown }).setOptions === 'function'
  ) {
    (loader as { setOptions(opts: ImageBitmapOptions): void }).setOptions({
      premultiplyAlpha: 'none',
      colorSpaceConversion: 'none',
    });
  }
}

function isLoadedTexture(result: unknown): result is THREE.Texture {
  const tex = result as Partial<THREE.Texture> | null;
  return (
    tex?.isTexture === true &&
    typeof tex.addEventListener === 'function' &&
    typeof tex.removeEventListener === 'function' &&
    typeof tex.dispose === 'function'
  );
}

async function loadTextureUrl(parser: ThreeGltfParser, effUri: string, url: string, key: string) {
  const handler = parser.options.manager.getHandler(effUri);
  const loader = handler ?? parser.textureLoader;
  // Handlers and Three's global cache retain ownership of their bitmaps.
  const ownsBitmap =
    !handler && 'isImageBitmapLoader' in parser.textureLoader && !THREE.Cache.enabled;
  if (ownsBitmap) configureLosslessImageBitmapLoader(loader);
  const result = await new Promise<unknown>((resolve, reject) =>
    loader.load(url, resolve, undefined, reject),
  );
  if (isLoadedTexture(result)) return result;
  const bitmap = isImageBitmapLike(result);
  if (!bitmap && !(typeof HTMLImageElement !== 'undefined' && result instanceof HTMLImageElement)) {
    throw new TypeError('Unsupported terrain texture load result');
  }
  const texture = new THREE.Texture(result);
  texture.needsUpdate = true;
  if (bitmap && ownsBitmap) {
    attachOwnedBitmapToTexture(texture, result);
    textureReloadDescriptors.set(texture, createBitmapReloadDescriptor(key, url, key));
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
  readonly keyOfSource: WeakMap<THREE.Source<unknown>, string>;
  readonly pathQueries: Map<string, string>;
}

function releaseClaims(claims: Set<SharedTexture>) {
  for (const entry of claims) {
    entry.refs--;
    if (!entry.refs) entry.texture?.dispose();
  }
  claims.clear();
}

function claimTexture(
  store: SharedTexStore,
  key: string,
  load: () => Promise<THREE.Texture>,
  adopt?: { readonly ownsBitmap: boolean; readonly reloadUrl: string },
) {
  const entry = store.byKey.get(key) ?? cacheSharedTexture(store, key, load(), adopt);
  if (!store.claims.has(entry)) entry.refs++;
  store.claims.add(entry);
  return entry.pending;
}

function evictSourceBucket(bySource: SharedTexStore['bySource'], tex?: THREE.Texture) {
  if (!tex?.source) return;
  const bucket = bySource.get(tex.source);
  const sig = texSamplerSig(tex);
  if (bucket?.get(sig) !== tex) return;
  bucket.delete(sig);
  if (bucket.size === 0) bySource.delete(tex.source);
}

function registerSourceBucket(bySource: SharedTexStore['bySource'], tex: THREE.Texture) {
  if (!tex.source) return;
  let bucket = bySource.get(tex.source);
  if (!bucket) {
    bucket = new Map();
    bySource.set(tex.source, bucket);
  }
  bucket.set(texSamplerSig(tex), tex);
}

function cacheSharedTexture(
  store: SharedTexStore,
  key: string,
  pending: Promise<THREE.Texture>,
  adopt?: { readonly ownsBitmap: boolean; readonly reloadUrl: string },
) {
  const { byKey, keyOf, keyOfSource, bySource } = store;
  const evict = (event?: { target: THREE.Texture }) => {
    const tex = event?.target;
    tex?.removeEventListener('dispose', evict);
    evictSourceBucket(bySource, tex);
    if (byKey.get(key) === entry) byKey.delete(key);
  };
  const loaded = (tex: THREE.Texture) => {
    if (!tex) {
      evict();
      return tex;
    }
    entry.texture = tex;
    keyOf.set(tex, key);
    if (tex.source && !keyOfSource.has(tex.source)) keyOfSource.set(tex.source, key);
    if (adopt?.ownsBitmap && isImageBitmapLike(tex.image)) {
      attachOwnedBitmapToTexture(tex, tex.image);
      if (!textureReloadDescriptors.has(tex)) {
        textureReloadDescriptors.set(tex, createBitmapReloadDescriptor(key, adopt.reloadUrl, key));
      }
    }
    registerSourceBucket(bySource, tex);
    tex.addEventListener('dispose', evict);
    if (!entry.refs) entry.texture?.dispose();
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
  const identityUrl =
    resolvedUrl.startsWith('blob:') && /^https?:/i.test(rawUrl) ? rawUrl : resolvedUrl;
  return { effUri, rawUrl, resolvedUrl, identityUrl };
}

function loadSharedExtraUri(store: SharedTexStore, parser: ThreeGltfParser, uri: string) {
  const { effUri, resolvedUrl, identityUrl } = resolveSharedTexUrl(store, parser, uri);
  const key = `${identityUrl}#${DEFAULT_ATLAS_SAMPLER_KEY}`;
  return claimTexture(store, key, async () => {
    const tex = await loadTextureUrl(parser, effUri, resolvedUrl, key);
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
  isFailed: () => boolean,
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
          if (!isFailed()) ud.__ashfoxNormalTex = tex;
        }),
      );
    }
  });
  await Promise.all(jobs);
}

function attachEmbeddedBitmaps(
  scene: THREE.Object3D,
  parser: ThreeGltfParser,
  isShared: (tex: THREE.Texture) => boolean,
): void {
  if (THREE.Cache.enabled || !('isImageBitmapLoader' in parser.textureLoader)) return;
  const seen = new Set<THREE.Texture>();
  forEachSceneTexture(scene, (tex) => {
    if (seen.has(tex) || isShared(tex) || detachBitmapCallbacks.has(tex)) return;
    seen.add(tex);
    if (isImageBitmapLike(tex.image)) attachOwnedBitmapToTexture(tex, tex.image);
  });
}

function loadSharedTexture(store: SharedTexStore, parser: ThreeGltfParser, index: number) {
  const json = parser.json as {
    textures?: { source?: number; sampler?: number }[];
    images?: { uri?: string }[];
    samplers?: { magFilter?: number; minFilter?: number; wrapS?: number; wrapT?: number }[];
  };
  const def = json.textures?.[index];
  const source = def?.source;
  const uri = source === undefined ? undefined : json.images?.[source]?.uri;
  if (source === undefined || !uri || uri.startsWith('data:') || uri.startsWith('blob:')) {
    return null;
  }
  const { effUri, rawUrl, resolvedUrl, identityUrl } = resolveSharedTexUrl(store, parser, uri);
  const sampler = def?.sampler === undefined ? null : (json.samplers?.[def.sampler] ?? null);
  const key = `${identityUrl}#${canonicalSamplerKey(sampler)}`;
  const handler = parser.options.manager.getHandler(effUri);
  const texLoader = handler ?? parser.textureLoader;
  const ownsBitmap =
    !handler && 'isImageBitmapLoader' in parser.textureLoader && !THREE.Cache.enabled;
  if (ownsBitmap) configureLosslessImageBitmapLoader(texLoader);
  return claimTexture(
    store,
    key,
    () => {
      const imgDef = json.images![source]!;
      const prevUri = imgDef.uri;
      const targetUri = resolvedUrl !== rawUrl ? resolvedUrl : effUri;
      if (targetUri !== prevUri) imgDef.uri = targetUri;
      try {
        return parser.loadTextureImage(index, source, texLoader);
      } finally {
        imgDef.uri = prevUri;
      }
    },
    { ownsBitmap, reloadUrl: resolvedUrl },
  );
}

async function finalizeSharedRoot(
  result: { readonly scene?: THREE.Object3D; readonly scenes?: readonly THREE.Object3D[] },
  store: SharedTexStore,
  parser: ThreeGltfParser,
  txSig: WeakMap<THREE.Texture, string>,
  owned: WeakMap<THREE.Object3D, Set<SharedTexture>>,
  isFailed: () => boolean,
): Promise<void> {
  const scene = result.scene ?? result.scenes?.[0];
  if (!scene || isFailed()) return releaseClaims(store.claims);
  reconcileSharedTexClones(scene, { keyOf: store.keyOf, bySource: store.bySource, txSig });
  attachEmbeddedBitmaps(scene, parser, (tex) => store.keyOf.has(tex));
  await attachTerrainNormals(store, parser, scene, isFailed);
  if (isFailed()) return releaseClaims(store.claims);
  owned.set(scene, store.claims);
}

function createSharedTextures() {
  const keyOf = new WeakMap<THREE.Texture, string>();
  const keyOfSource = new WeakMap<THREE.Source<unknown>, string>();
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
    const store = { byKey, keyOf, keyOfSource, bySource, pathQueries, claims };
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
      afterRoot: (result) => finalizeSharedRoot(result, store, parser, txSig, owned, () => failed),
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
  const sharedKeyOf = (tex: THREE.Texture): string | undefined =>
    keyOf.get(tex) ?? (tex.source ? keyOfSource.get(tex.source) : undefined);
  const hasSharedSource = (tex: THREE.Texture): boolean =>
    Boolean(tex.source && bySource.has(tex.source));
  return {
    plugin,
    recordTransforms,
    release,
    trackUrlQuery,
    isShared,
    sharedKeyOf,
    hasSharedSource,
  };
}

const ashfoxSharedTextures = createSharedTextures();

export const isSharedTexture = (tex: THREE.Texture): boolean => ashfoxSharedTextures.isShared(tex);
export const getSharedTextureKey = (tex: THREE.Texture): string | undefined =>
  ashfoxSharedTextures.sharedKeyOf(tex);
export const hasSharedTextureSource = (tex: THREE.Texture): boolean =>
  ashfoxSharedTextures.hasSharedSource(tex);
export const releaseSharedTextures = (root: THREE.Object3D): void =>
  ashfoxSharedTextures.release(root);
export const registerSharedTextures = <T extends AshfoxGltfLoaderLike>(loader: T): T => {
  loader.register?.(ashfoxSharedTextures.plugin);
  return loader;
};
export const trackSharedTextureUrlQuery = (url: string): void =>
  ashfoxSharedTextures.trackUrlQuery(url);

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
