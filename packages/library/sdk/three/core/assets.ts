import * as THREE from 'three';
import type {
  AshfoxGlbLoadOptions,
  AshfoxGltfLoaderLike,
  ThreeGltf,
  ThreeGltfLoaderPlugin,
  ThreeGltfParser,
} from './adapter';
import { regionalWait } from './regionalResidency';
import { prepareAshfoxTemplate } from './glbPrepare';
import { texSamplerSig, texViewSig } from './helpers';
import type { AshfoxHooksDoc, AshfoxInstancedGroup } from './types';

/**
 * Pass as fetchFn for immutable asset URLs within one delivery lifetime.
 * The owner signal drops all files. Each request signal only stops its own wait.
 * Ranges and customized requests stay with the supplied transport.
 */
export function createAshfoxAssetFetch(
  owner: AbortSignal,
  transport: typeof fetch = fetch,
): typeof fetch {
  const files = new Map<string, Promise<() => Response>>();
  owner.addEventListener('abort', () => files.clear(), { once: true });
  return async (input, init = {}) => {
    const { signal, headers, cache = 'default', ...options } = init;
    const caller = signal ?? (input instanceof Request ? input.signal : undefined);
    const wait = caller ? AbortSignal.any([owner, caller]) : owner;
    wait.throwIfAborted();
    if (
      input instanceof Request ||
      headers ||
      Object.keys(options).length ||
      (cache !== 'default' && cache !== 'reload')
    ) {
      return transport(input, { ...init, signal: wait });
    }
    const key = String(input);
    let entry = cache === 'reload' ? undefined : files.get(key);
    if (!entry) {
      const forget = () => {
        if (files.get(key) === entry) files.delete(key);
      };
      entry = transport(input, { ...init, signal: owner }).then(async (response) => {
        if (!response.ok || response.status === 206) {
          forget();
          return () => response.clone();
        }
        const bytes = response.body && (await response.arrayBuffer());
        return () => new Response(bytes, response);
      });
      files.set(key, entry);
      entry.catch(forget);
    }
    const respond = await regionalWait(entry, wait);
    wait.throwIfAborted();
    return respond();
  };
}

/** Stable placement phase in cycles. A reload at the same transform resumes the same clock. */
export function placementPhase(matrix: THREE.Matrix4): number {
  const e = matrix.elements;
  const turn = e[12] * 0.754877666 + e[13] * 0.569840296 + e[14] * 0.438579021;
  return turn - Math.floor(turn);
}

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

export const DEFAULT_ATLAS_SAMPLER_KEY =
  '{"magFilter":9729,"minFilter":9987,"wrapS":10497,"wrapT":10497}';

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
const bitmapReleaseListeners = new WeakMap<object, Set<() => void>>();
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

let skippedPlaceholderTex: THREE.DataTexture | null = null;

const stripTexUrlQuery = (url: string): string => url.split(/[?#]/u)[0] ?? url;

const normalizeSkipUrls = (urls: readonly string[] | undefined): ReadonlySet<string> | undefined =>
  urls?.length ? new Set(urls.map(stripTexUrlQuery)) : undefined;

const skipScopeKey = (urls: readonly string[] | undefined): string =>
  urls?.length ? `\0skip:${[...new Set(urls.map(stripTexUrlQuery))].sort().join('\0')}` : '';

/** Returns a shared 1x1 placeholder texture for skipped terrain atlas PNG URIs (zero fetch/upload). */
function getSkippedPlaceholderTexture(): THREE.DataTexture {
  if (skippedPlaceholderTex) return skippedPlaceholderTex;
  const tex = new THREE.DataTexture(new Uint8Array(4), 1, 1, THREE.RGBAFormat);
  tex.source.dataReady = false;
  tex.needsUpdate = false;
  skippedPlaceholderTex = tex;
  return tex;
}

function isSkippedTextureUrl(store: SharedTexStore, rawUrl: string, identityUrl: string): boolean {
  if (!store.skipUrls?.size) return false;
  return (
    store.skipUrls.has(stripTexUrlQuery(rawUrl)) ||
    store.skipUrls.has(stripTexUrlQuery(identityUrl))
  );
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
  const listeners = bitmapReleaseListeners.get(state.bitmap);
  if (listeners) {
    bitmapReleaseListeners.delete(state.bitmap);
    for (const fn of listeners) fn();
  }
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

const textureOwner = (tex: THREE.Texture): THREE.Texture =>
  ashfoxSharedTextures.ownerOf(tex) ?? tex;

export function getTextureReloadDescriptor(
  tex: THREE.Texture,
): OwnedBitmapReloadDescriptor | undefined {
  return textureReloadDescriptors.get(textureOwner(tex));
}

export function releaseTextureImageAfterUpload(tex: THREE.Texture): boolean {
  const owner = textureOwner(tex);
  const detach = detachBitmapCallbacks.get(owner);
  const desc = textureReloadDescriptors.get(owner);
  if (!detach || !desc) return false;
  const img = tex.image as { width?: number; height?: number } | null;
  if (img?.width && img?.height && (!desc.width || !desc.height)) {
    textureReloadDescriptors.set(owner, {
      ...desc,
      width: img.width,
      height: img.height,
    });
  }
  tex.image = null;
  detach();
  return true;
}

async function fetchReloadBitmap(url: string, fetchFn?: typeof fetch): Promise<ImageBitmap> {
  const read = fetchFn ?? (typeof fetch === 'function' ? fetch : undefined);
  if (!read || typeof createImageBitmap !== 'function') {
    throw new Error(`Texture reload unavailable: ${url}`);
  }
  const res = await read(url);
  if (!res.ok) throw new Error(`Texture reload failed (${res.status}): ${url}`);
  const blob = await res.blob();
  const bitmap = await createImageBitmap(blob, {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  registerOwnedBitmap(bitmap);
  return bitmap;
}

function reloadDescriptorKey(desc: OwnedBitmapReloadDescriptor): string {
  return desc.version && desc.version !== desc.key ? `${desc.key}\0${desc.version}` : desc.key;
}

/** Coalesces concurrent reloads for the same versioned descriptor; caller receives a retained bitmap. */
export async function reloadTextureSource(
  desc: OwnedBitmapReloadDescriptor,
): Promise<ImageBitmap | null> {
  const cacheKey = reloadDescriptorKey(desc);
  let entry = inflightBitmapReloads.get(cacheKey);
  if (!entry) {
    entry = {
      promise: desc.reload(),
      waiters: 0,
      released: false,
    };
    const created = entry;
    void created.promise.then(
      () => {
        if (inflightBitmapReloads.get(cacheKey) === created) {
          inflightBitmapReloads.delete(cacheKey);
        }
      },
      () => {
        if (inflightBitmapReloads.get(cacheKey) === created) {
          inflightBitmapReloads.delete(cacheKey);
        }
      },
    );
    inflightBitmapReloads.set(cacheKey, entry);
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
      if (inflightBitmapReloads.get(cacheKey) === entry) {
        inflightBitmapReloads.delete(cacheKey);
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

let nextFetchScopeId = 0;
const fetchScopeIds = new WeakMap<typeof fetch, number>();

function isEphemeralUrl(url: string): boolean {
  return /^(blob:|data:)/i.test(url);
}

export function fetchScopeToken(fetchFn?: typeof fetch): string {
  if (!fetchFn) return '';
  let id = fetchScopeIds.get(fetchFn);
  if (id === undefined) {
    nextFetchScopeId += 1;
    id = nextFetchScopeId;
    fetchScopeIds.set(fetchFn, id);
  }
  return `\0s${id}`;
}

export function sharedTextureKey(
  identityUrl: string,
  samplerKey: string,
  fetchFn?: typeof fetch,
): string {
  return `${identityUrl}${fetchScopeToken(fetchFn)}#${samplerKey}`;
}

function createBitmapReloadDescriptor(
  key: string,
  identityUrl: string,
  resolvedUrl: string,
  fetchFn?: typeof fetch,
): OwnedBitmapReloadDescriptor | undefined {
  if (isEphemeralUrl(identityUrl)) return undefined;
  if (isEphemeralUrl(resolvedUrl) && !fetchFn) return undefined;
  return {
    key,
    url: identityUrl,
    version: key,
    reload: () => fetchReloadBitmap(identityUrl, fetchFn),
  };
}

export function canonicalSamplerKey(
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

async function loadTextureUrl(
  parser: ThreeGltfParser,
  effUri: string,
  url: string,
  key: string,
  identityUrl: string,
  fetchFn?: typeof fetch,
) {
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
    const desc = createBitmapReloadDescriptor(key, identityUrl, url, fetchFn);
    if (desc) textureReloadDescriptors.set(texture, desc);
  }
  return texture;
}

interface SharedTexView {
  readonly texture: THREE.Texture;
  refs: number;
  readonly release: () => void;
}

interface SharedTexture {
  readonly key: string;
  readonly pending: Promise<THREE.Texture>;
  readonly views: Map<string, SharedTexView>;
  refs: number;
  readonly release: () => void;
  texture?: THREE.Texture;
  sourceData?: unknown;
  sourceVersion?: number;
}

type SharedRef = SharedTexture | SharedTexView;

interface TextureAdoptOptions {
  readonly ownsBitmap: boolean;
  readonly identityUrl: string;
  readonly reloadUrl: string;
  readonly fetchFn?: typeof fetch;
}

interface SharedTexStore {
  /** Claims the parse's root releases; `drafts` are the direct ones, released by disposal. */
  readonly owned: Set<SharedRef>;
  readonly drafts: Map<() => void, SharedTexture>;
  readonly bySource: WeakMap<THREE.Source<unknown>, Map<string, SharedTexture>>;
  readonly byKey: Map<string, SharedTexture>;
  readonly keyOf: WeakMap<THREE.Texture, string>;
  readonly keyOfSource: WeakMap<THREE.Source<unknown>, string>;
  readonly entryOf: WeakMap<THREE.Texture, SharedTexture>;
  readonly pathQueries: Map<string, string>;
  readonly fetchFn?: typeof fetch;
  readonly query?: string;
  readonly skipUrls?: ReadonlySet<string>;
}

function retainRef(owned: Set<SharedRef>, ref: SharedRef): void {
  if (owned.has(ref)) return;
  ref.refs += 1;
  owned.add(ref);
}

function releaseRefs(owned: Set<SharedRef>): void {
  const items = [...owned];
  owned.clear();
  for (const ref of items) {
    ref.refs -= 1;
    if (ref.refs <= 0) ref.release();
  }
}

function releaseClaims(store: SharedTexStore): void {
  for (const drop of store.drafts.keys()) drop();
  releaseRefs(store.owned);
}

function evictSourceBucket(
  bySource: SharedTexStore['bySource'],
  entry: SharedTexture,
  tex?: THREE.Texture,
) {
  if (!tex?.source) return;
  const bucket = bySource.get(tex.source);
  const sig = texSamplerSig(tex);
  if (bucket?.get(sig) !== entry) return;
  bucket.delete(sig);
  if (bucket.size === 0) bySource.delete(tex.source);
}

function registerSourceBucket(
  bySource: SharedTexStore['bySource'],
  entry: SharedTexture,
  tex: THREE.Texture,
) {
  if (!tex.source) return;
  let bucket = bySource.get(tex.source);
  if (!bucket) {
    bucket = new Map();
    bySource.set(tex.source, bucket);
  }
  bucket.set(texSamplerSig(tex), entry);
}

function cacheSharedTexture(
  store: SharedTexStore,
  key: string,
  load: () => Promise<THREE.Texture>,
  adopt?: TextureAdoptOptions,
) {
  const { byKey, keyOf, keyOfSource, entryOf, bySource } = store;
  const cached = byKey.get(key);
  if (cached) return cached;
  const evict = (event?: { target: THREE.Texture }) => {
    const tex = event?.target;
    tex?.removeEventListener('dispose', evict);
    evictSourceBucket(bySource, entry, tex);
    if (byKey.get(key) === entry) byKey.delete(key);
  };
  const loaded = (tex: THREE.Texture) => {
    if (!tex) {
      evict();
      return tex;
    }
    entry.texture = tex;
    entry.sourceData = tex.source?.data;
    entry.sourceVersion = tex.source?.version;
    keyOf.set(tex, key);
    entryOf.set(tex, entry);
    if (tex.source && !keyOfSource.has(tex.source)) keyOfSource.set(tex.source, key);
    if (adopt?.ownsBitmap && isImageBitmapLike(tex.image)) {
      attachOwnedBitmapToTexture(tex, tex.image);
      if (!textureReloadDescriptors.has(tex)) {
        const desc = createBitmapReloadDescriptor(
          key,
          adopt.identityUrl,
          adopt.reloadUrl,
          adopt.fetchFn,
        );
        if (desc) textureReloadDescriptors.set(tex, desc);
      }
    }
    registerSourceBucket(bySource, entry, tex);
    tex.addEventListener('dispose', evict);
    if (!entry.refs) entry.release();
    return tex;
  };
  const entry: SharedTexture = {
    key,
    pending: load().then(loaded),
    views: new Map(),
    refs: 0,
    release: () => entry.texture?.dispose(),
  };
  void entry.pending.catch(() => evict());
  byKey.set(key, entry);
  return entry;
}

function resolveSharedTexUrl(store: SharedTexStore, parser: ThreeGltfParser, uri: string) {
  const baseDir = parser.options.path ?? '';
  const q = store.query ?? (store.fetchFn ? undefined : store.pathQueries.get(baseDir));
  const effUri = q && !uri.includes('?') ? `${uri}${q}` : uri;
  const raw = THREE.LoaderUtils.resolveURL(effUri, baseDir);
  const rawUrl = /^https?:/i.test(raw) ? new URL(raw).href : raw;
  const resolvedUrl = parser.options.manager.resolveURL?.(rawUrl) ?? rawUrl;
  const identityUrl =
    resolvedUrl.startsWith('blob:') && /^https?:/i.test(rawUrl) ? rawUrl : resolvedUrl;
  return { effUri, rawUrl, resolvedUrl, identityUrl };
}

function loadSharedExtraUri(store: SharedTexStore, parser: ThreeGltfParser, uri: string) {
  const { effUri, rawUrl, resolvedUrl, identityUrl } = resolveSharedTexUrl(store, parser, uri);
  if (isSkippedTextureUrl(store, rawUrl, identityUrl)) {
    return Promise.resolve(getSkippedPlaceholderTexture());
  }
  const key = sharedTextureKey(identityUrl, DEFAULT_ATLAS_SAMPLER_KEY, store.fetchFn);
  const entry = cacheSharedTexture(store, key, async () => {
    const tex = await loadTextureUrl(parser, effUri, resolvedUrl, key, identityUrl, store.fetchFn);
    tex.flipY = false;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    return tex;
  });
  retainRef(store.owned, entry);
  return entry.pending;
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
      const { rawUrl, identityUrl } = resolveSharedTexUrl(store, parser, uri);
      if (isSkippedTextureUrl(store, rawUrl, identityUrl)) continue;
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
  if (isSkippedTextureUrl(store, rawUrl, identityUrl)) {
    const placeholder = getSkippedPlaceholderTexture();
    store.keyOf.set(placeholder, '__ashfox_skipped_terrain__');
    return Promise.resolve(placeholder);
  }
  const sampler = def?.sampler === undefined ? null : (json.samplers?.[def.sampler] ?? null);
  const key = sharedTextureKey(identityUrl, canonicalSamplerKey(sampler), store.fetchFn);
  const handler = parser.options.manager.getHandler(effUri);
  const texLoader = handler ?? parser.textureLoader;
  const ownsBitmap =
    !handler && 'isImageBitmapLoader' in parser.textureLoader && !THREE.Cache.enabled;
  if (ownsBitmap) configureLosslessImageBitmapLoader(texLoader);
  const entry = cacheSharedTexture(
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
    { ownsBitmap, identityUrl, reloadUrl: resolvedUrl, fetchFn: store.fetchFn },
  );
  entry.refs += 1;
  const drop = () => {
    if (store.drafts.delete(drop) && --entry.refs <= 0) entry.release();
  };
  store.drafts.set(drop, entry);
  return entry.pending.then((orig) => {
    if (!orig || !entry.refs) return orig;
    const draft = orig.clone();
    store.keyOf.set(draft, entry.key);
    store.entryOf.set(draft, entry);
    // A direct caller releases only its own claim; after afterRoot the root holds it instead.
    draft.addEventListener('dispose', drop);
    return draft;
  });
}

function acquireTexView(
  store: SharedTexStore,
  entry: SharedTexture,
  val: THREE.Texture,
): SharedTexView {
  const sig = texViewSig(val);
  const existing = entry.views.get(sig);
  // An edited view keeps its state for its holders; an equal request gets a new one.
  if (existing && texViewSig(existing.texture) === sig) return existing;
  // Keep the cached original immutable and never bind it directly to a material slot.
  const viewTex = val === entry.texture ? val.clone() : val;
  const evictView = () => {
    viewTex.removeEventListener('dispose', evictView);
    if (entry.views.get(sig) === view) entry.views.delete(sig);
  };
  const view: SharedTexView = {
    texture: viewTex,
    refs: 0,
    release: () => {
      viewTex.dispose();
      entry.refs -= 1;
      if (entry.refs <= 0) entry.release();
    },
  };
  entry.views.set(sig, view);
  entry.refs += 1;
  store.entryOf.set(viewTex, entry);
  store.keyOf.set(viewTex, entry.key);
  viewTex.addEventListener('dispose', evictView);
  return view;
}

function bindMaterialSharedViews(mat: THREE.Material, store: SharedTexStore): void {
  for (const [slot, val] of Object.entries(mat)) {
    if (!isLoadedTexture(val) || !val.source) continue;
    const entry = store.bySource.get(val.source)?.get(texSamplerSig(val));
    if (!entry || !store.owned.has(entry)) continue;
    const view = acquireTexView(store, entry, val);
    if (val !== view.texture) Reflect.set(mat, slot, view.texture);
    retainRef(store.owned, view);
  }
}

function restoreEntrySourceVersion(ref: SharedRef): void {
  if (!('views' in ref)) return;
  const src = ref.texture?.source;
  if (
    src &&
    ref.sourceVersion !== undefined &&
    (src.data === ref.sourceData || (ref.sourceData !== null && src.data === null))
  ) {
    src.version = ref.sourceVersion;
  }
}

function bindSharedTexViews(scene: THREE.Object3D, store: SharedTexStore): void {
  scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (mat) bindMaterialSharedViews(mat, store);
    }
  });
  for (const ref of store.owned) restoreEntrySourceVersion(ref);
}

async function finalizeSharedRoot(
  result: { readonly scene?: THREE.Object3D; readonly scenes?: readonly THREE.Object3D[] },
  store: SharedTexStore,
  parser: ThreeGltfParser,
  owned: WeakMap<THREE.Object3D, Set<SharedRef>>,
  isFailed: () => boolean,
): Promise<void> {
  const scene = result.scene ?? result.scenes?.[0];
  if (!scene || isFailed()) return releaseClaims(store);
  // The root takes over every direct claim of this parse, bound to the scene or discarded.
  for (const [drop, entry] of store.drafts) {
    retainRef(store.owned, entry);
    drop();
  }
  bindSharedTexViews(scene, store);
  attachEmbeddedBitmaps(scene, parser, (tex) => store.keyOf.has(tex));
  await attachTerrainNormals(store, parser, scene, isFailed);
  if (isFailed()) return releaseClaims(store);
  owned.set(scene, store.owned);
}

function createSharedTextures() {
  const keyOf = new WeakMap<THREE.Texture, string>();
  const keyOfSource = new WeakMap<THREE.Source<unknown>, string>();
  const entryOf = new WeakMap<THREE.Texture, SharedTexture>();
  const bySource = new WeakMap<THREE.Source<unknown>, Map<string, SharedTexture>>();
  const byKey = new Map<string, SharedTexture>();
  const pathQueries = new Map<string, string>();
  const owned = new WeakMap<THREE.Object3D, Set<SharedRef>>();
  const trackUrlQuery = (url: string): void => {
    const q = url.indexOf('?');
    if (q < 0) return;
    const base = url.slice(0, url.lastIndexOf('/', q) + 1);
    pathQueries.set(base, url.slice(q).split('#', 1)[0]!);
  };
  const createPlugin =
    (options?: SharedTexturePluginOptions) =>
    (parser: ThreeGltfParser): ThreeGltfLoaderPlugin => {
      const store: SharedTexStore = {
        byKey,
        keyOf,
        keyOfSource,
        entryOf,
        bySource,
        pathQueries,
        owned: new Set(),
        drafts: new Map(),
        fetchFn: options?.fetchFn,
        query: options?.query,
        skipUrls: normalizeSkipUrls(options?.skipTextureUrls),
      };
      // Geometry and other dependencies can fail before afterRoot runs.
      const parse = parser.parse.bind(parser);
      let failed = false;
      parser.parse = (done, fail) =>
        parse(done, (error) => {
          failed = true;
          releaseClaims(store);
          if (!fail) throw error;
          fail(error);
        });
      return {
        name: 'ashfox_shared_textures',
        afterRoot: (result) => finalizeSharedRoot(result, store, parser, owned, () => failed),
        loadTexture: (index) => (failed ? null : loadSharedTexture(store, parser, index)),
      };
    };
  const plugin = createPlugin();
  const release = (root: THREE.Object3D) => {
    const refs = owned.get(root);
    if (!refs) return;
    owned.delete(root);
    releaseRefs(refs);
  };
  const isShared = (tex: THREE.Texture): boolean => keyOf.has(tex);
  const sharedKeyOf = (tex: THREE.Texture): string | undefined =>
    keyOf.get(tex) ?? (tex.source ? keyOfSource.get(tex.source) : undefined);
  const hasSharedSource = (tex: THREE.Texture): boolean =>
    Boolean(tex.source && bySource.has(tex.source));
  const ownerOf = (tex: THREE.Texture): THREE.Texture | undefined => entryOf.get(tex)?.texture;
  return {
    plugin,
    createPlugin,
    release,
    trackUrlQuery,
    isShared,
    sharedKeyOf,
    hasSharedSource,
    ownerOf,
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
interface SharedTexturePluginOptions {
  readonly fetchFn?: typeof fetch;
  readonly query?: string;
  readonly skipTextureUrls?: readonly string[];
}

export const registerSharedTextures = <T extends AshfoxGltfLoaderLike>(
  loader: T,
  options?: SharedTexturePluginOptions,
): T => {
  loader.register?.(
    options ? ashfoxSharedTextures.createPlugin(options) : ashfoxSharedTextures.plugin,
  );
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

const MAX_TEMPLATE_CACHE_BYTES = 512 * 1024 * 1024;
const MAX_TEMPLATE_CACHE_ENTRIES = 64;

interface AshfoxTemplateCacheOptions {
  readonly maxBytes?: number;
  readonly maxEntries?: number;
}

interface ResourceCharge {
  readonly key: object;
  readonly bytes: number;
}

interface ResourceRef {
  readonly bytes: number;
  refs: number;
}

function arrayByteLength(value: unknown): number {
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value.byteLength;
  return 0;
}

function imageByteLength(image: unknown): number {
  if (!image || typeof image !== 'object') return 0;
  const img = image as { data?: unknown; width?: number; height?: number; depth?: number };
  const dataBytes = arrayByteLength(img.data);
  if (dataBytes > 0) return dataBytes;
  if (typeof img.width === 'number' && typeof img.height === 'number') {
    const depth = typeof img.depth === 'number' && img.depth > 0 ? img.depth : 1;
    return Math.max(0, img.width * img.height * depth * 4);
  }
  return 0;
}

function collectGeometryCharges(geom: THREE.BufferGeometry, out: Map<object, number>): void {
  const pushArray = (arr: unknown): void => {
    if (!arr || typeof arr !== 'object' || out.has(arr)) return;
    const bytes = arrayByteLength(arr);
    if (bytes > 0) out.set(arr, bytes);
  };
  if (geom.index) pushArray(geom.index.array);
  for (const attr of Object.values(geom.attributes)) {
    const interleaved = attr as { data?: { array?: unknown }; array?: unknown };
    pushArray(interleaved.data?.array ?? interleaved.array);
  }
}

function collectTextureCharge(tex: THREE.Texture, out: Map<object, number>): void {
  const img: unknown = tex.image;
  if (Array.isArray(img)) {
    for (const face of img) {
      if (!face || typeof face !== 'object' || out.has(face)) continue;
      const bytes = imageByteLength(face);
      if (bytes > 0) out.set(face, bytes);
    }
    return;
  }
  const obj = img && typeof img === 'object' ? (img as { data?: unknown }) : undefined;
  const data = obj?.data && typeof obj.data === 'object' ? obj.data : undefined;
  const key = data ?? obj;
  if (!key || out.has(key)) return;
  const bytes = imageByteLength(img);
  if (bytes > 0) out.set(key, bytes);
}

function collectTemplateResources(root: THREE.Object3D): ResourceCharge[] {
  const out = new Map<object, number>();
  const geoms = new Set<THREE.BufferGeometry>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry || geoms.has(mesh.geometry)) return;
    geoms.add(mesh.geometry);
    collectGeometryCharges(mesh.geometry, out);
  });
  forEachSceneTexture(root, (tex) => collectTextureCharge(tex, out));
  return [...out].map(([key, bytes]) => ({ key, bytes }));
}

function additionalResourceBytes(
  charges: readonly ResourceCharge[],
  resourceRefs: ReadonlyMap<object, ResourceRef>,
): number {
  let added = 0;
  for (const charge of charges) {
    if (!resourceRefs.has(charge.key)) added += charge.bytes;
  }
  return added;
}

function chargeResources(
  charges: readonly ResourceCharge[],
  resourceRefs: Map<object, ResourceRef>,
): number {
  let added = 0;
  for (const charge of charges) {
    const existing = resourceRefs.get(charge.key);
    if (existing) existing.refs += 1;
    else {
      resourceRefs.set(charge.key, { bytes: charge.bytes, refs: 1 });
      added += charge.bytes;
    }
  }
  return added;
}

function unchargeResources(
  charges: readonly ResourceCharge[],
  resourceRefs: Map<object, ResourceRef>,
): number {
  let freed = 0;
  for (const charge of charges) {
    const existing = resourceRefs.get(charge.key);
    if (!existing) continue;
    existing.refs -= 1;
    if (existing.refs <= 0) {
      resourceRefs.delete(charge.key);
      freed += existing.bytes;
    }
  }
  return freed;
}

const DISPOSED_ERROR = () => new Error('Ashfox runtime disposed');

interface TemplateWaiterState {
  count: number;
  ac?: AbortController;
}

const ABORT_ERROR = () => new DOMException('Aborted', 'AbortError');

const settleTemplateWaiter = (
  s: TemplateCacheState,
  key: string,
  pending: Promise<AshfoxTemplate>,
  abort: boolean,
): void => {
  const waiter = s.waiters.get(pending);
  if (!waiter) return;
  waiter.count -= 1;
  if (waiter.count > 0) return;
  s.waiters.delete(pending);
  if (abort && waiter.ac) {
    if (s.entries.get(key) === pending) s.entries.delete(key);
    waiter.ac.abort();
  }
  if (abort) notifyTemplatePressure(s);
};

const attachTemplateWaiter = (
  s: TemplateCacheState,
  key: string,
  pending: Promise<AshfoxTemplate>,
  signal?: AbortSignal,
): Promise<AshfoxTemplate> => {
  const waiter = s.waiters.get(pending);
  if (waiter) waiter.count += 1;
  else s.waiters.set(pending, { count: 1 });
  return new Promise<AshfoxTemplate>((resolve, reject) => {
    let done = false;
    const finish = (abort: boolean): boolean => {
      if (done) return false;
      done = true;
      signal?.removeEventListener('abort', onAbort);
      settleTemplateWaiter(s, key, pending, abort);
      return true;
    };
    const onAbort = () => finish(true) && reject(ABORT_ERROR());
    if (signal?.aborted) return void onAbort();
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (tpl) => {
        if (!finish(false)) return;
        if (s.disposed) return reject(DISPOSED_ERROR());
        s.refs.set(tpl, (s.refs.get(tpl) ?? 0) + 1);
        resolve(tpl);
      },
      (err) => finish(false) && reject(err),
    );
  });
};

interface TemplateCacheState {
  readonly maxBytes: number;
  readonly maxEntries: number;
  readonly entries: Map<string, Promise<AshfoxTemplate>>;
  readonly ready: Set<AshfoxTemplate>;
  readonly active: Set<AshfoxTemplate>;
  readonly refs: Map<AshfoxTemplate, number>;
  readonly waiters: Map<Promise<AshfoxTemplate>, TemplateWaiterState>;
  readonly pendingOf: Map<AshfoxTemplate, Promise<AshfoxTemplate>>;
  readonly resolved: Map<Promise<AshfoxTemplate>, AshfoxTemplate>;
  readonly templateCharges: Map<AshfoxTemplate, ResourceCharge[]>;
  readonly resourceRefs: Map<object, ResourceRef>;
  readonly resourceOwners: Map<object, Set<AshfoxTemplate>>;
  /** FIFO of queued acquisitions: settle callback to cache key. */
  readonly pressureWaiters: Map<(err?: Error) => void, string>;
  heldBytes: number;
  highWaterBytes: number;
  highWaterEntries: number;
  evictions: number;
  pinnedWaits: number;
  inflightLoads: number;
  disposed: boolean;
}

function createCacheState(options: AshfoxTemplateCacheOptions): TemplateCacheState {
  return {
    maxBytes: options.maxBytes ?? MAX_TEMPLATE_CACHE_BYTES,
    maxEntries: options.maxEntries ?? MAX_TEMPLATE_CACHE_ENTRIES,
    entries: new Map(),
    ready: new Set(),
    active: new Set(),
    refs: new Map(),
    waiters: new Map(),
    pendingOf: new Map(),
    resolved: new Map(),
    templateCharges: new Map(),
    resourceRefs: new Map(),
    resourceOwners: new Map(),
    pressureWaiters: new Map(),
    heldBytes: 0,
    highWaterBytes: 0,
    highWaterEntries: 0,
    evictions: 0,
    pinnedWaits: 0,
    inflightLoads: 0,
    disposed: false,
  };
}

function isTplPinned(s: TemplateCacheState, tpl: AshfoxTemplate): boolean {
  const owner = s.pendingOf.get(tpl);
  return (s.refs.get(tpl) ?? 0) > 0 || (owner !== undefined && s.waiters.has(owner));
}

function hasCacheCapacity(s: TemplateCacheState, addBytes: number, addSlots: number): boolean {
  return (
    s.heldBytes + addBytes <= s.maxBytes &&
    s.ready.size + s.inflightLoads + addSlots <= s.maxEntries
  );
}

function hasAnyPinnedOrInflight(s: TemplateCacheState): boolean {
  if (s.inflightLoads > 0) return true;
  for (const tpl of s.ready) if (isTplPinned(s, tpl)) return true;
  return false;
}

function touchCacheEntry(
  entries: Map<string, Promise<AshfoxTemplate>>,
  url: string,
  pending: Promise<AshfoxTemplate>,
): void {
  if (entries.get(url) !== pending) return;
  entries.delete(url);
  entries.set(url, pending);
}

function reclaimTemplateEntry(s: TemplateCacheState, tpl: AshfoxTemplate): boolean {
  if (s.active.has(tpl) || isTplPinned(s, tpl) || !s.ready.delete(tpl)) return false;
  const owner = s.pendingOf.get(tpl);
  s.refs.delete(tpl);
  s.pendingOf.delete(tpl);
  if (owner) s.resolved.delete(owner);
  const charges = s.templateCharges.get(tpl);
  if (charges) {
    s.templateCharges.delete(tpl);
    for (const c of charges) {
      const owners = s.resourceOwners.get(c.key);
      if (owners) {
        owners.delete(tpl);
        if (owners.size === 0) s.resourceOwners.delete(c.key);
      }
    }
    s.heldBytes = Math.max(0, s.heldBytes - unchargeResources(charges, s.resourceRefs));
  }
  releaseSceneResources(tpl.scene);
  return true;
}

function trackBitmapRelease(s: TemplateCacheState, key: object): void {
  if (!ownedBitmaps.has(key)) return;
  let listeners = bitmapReleaseListeners.get(key);
  if (!listeners) {
    listeners = new Set();
    bitmapReleaseListeners.set(key, listeners);
  }
  listeners.add(() => {
    const ref = s.resourceRefs.get(key);
    if (!ref) return;
    s.resourceRefs.delete(key);
    s.heldBytes = Math.max(0, s.heldBytes - ref.bytes);
    const owners = s.resourceOwners.get(key);
    if (owners) {
      for (const tpl of owners) {
        const list = s.templateCharges.get(tpl);
        if (list)
          s.templateCharges.set(
            tpl,
            list.filter((c) => c.key !== key),
          );
      }
      s.resourceOwners.delete(key);
    }
    notifyTemplatePressure(s);
  });
}

function evictUnpinnedTemplates(s: TemplateCacheState, addBytes: number, addSlots: number): void {
  for (const [url, pending] of s.entries) {
    if (hasCacheCapacity(s, addBytes, addSlots)) break;
    const tpl = s.resolved.get(pending);
    if (!tpl || isTplPinned(s, tpl)) continue;
    s.entries.delete(url);
    s.active.delete(tpl);
    if (reclaimTemplateEntry(s, tpl)) s.evictions += 1;
  }
}

/** Admits queued acquisitions: new loads in FIFO order, a key already loading at once. */
function notifyTemplatePressure(s: TemplateCacheState): void {
  for (const [settle, key] of s.pressureWaiters) {
    if (!s.entries.has(key)) {
      evictUnpinnedTemplates(s, 1, 1);
      if (!hasCacheCapacity(s, 1, 1) && hasAnyPinnedOrInflight(s)) continue;
    }
    settle();
  }
}

function queueTemplateAcquire(
  s: TemplateCacheState,
  key: string,
  start: () => Promise<AshfoxTemplate>,
  signal?: AbortSignal,
): Promise<AshfoxTemplate> {
  return new Promise<AshfoxTemplate>((resolve, reject) => {
    const settle = (err?: Error): void => {
      if (!s.pressureWaiters.delete(settle)) return;
      signal?.removeEventListener('abort', onAbort);
      // An earlier listener on the same signal may free capacity before onAbort runs.
      if (signal?.aborted) reject(ABORT_ERROR());
      else if (err) reject(err);
      else resolve(start());
    };
    const onAbort = () => settle();
    s.pressureWaiters.set(settle, key);
    signal?.addEventListener('abort', onAbort);
    notifyTemplatePressure(s);
    if (s.pressureWaiters.has(settle)) s.pinnedWaits += 1;
  });
}

function admitLoadedTemplate(
  s: TemplateCacheState,
  url: string,
  pending: Promise<AshfoxTemplate>,
  gltf: { readonly scene: THREE.Object3D; readonly animations: readonly THREE.AnimationClip[] },
): AshfoxTemplate {
  // Every owner aborted and the loader ignored the signal: nobody can ever release it.
  if (s.disposed || !s.waiters.has(pending)) {
    releaseSceneResources(gltf.scene);
    throw s.disposed ? DISPOSED_ERROR() : ABORT_ERROR();
  }
  prepareAshfoxTemplate(gltf.scene);
  const charges = collectTemplateResources(gltf.scene);
  evictUnpinnedTemplates(s, additionalResourceBytes(charges, s.resourceRefs), 1);
  const hooks = (gltf.scene.userData as { ashfox?: { hooks?: AshfoxHooksDoc } } | undefined)?.ashfox
    ?.hooks;
  const tpl: AshfoxTemplate = { scene: gltf.scene, animations: gltf.animations, hooks };
  s.heldBytes += chargeResources(charges, s.resourceRefs);
  s.templateCharges.set(tpl, charges);
  for (const c of charges) {
    let owners = s.resourceOwners.get(c.key);
    if (!owners) {
      owners = new Set();
      s.resourceOwners.set(c.key, owners);
      trackBitmapRelease(s, c.key);
    }
    owners.add(tpl);
  }
  s.ready.add(tpl);
  s.pendingOf.set(tpl, pending);
  s.resolved.set(pending, tpl);
  s.highWaterBytes = Math.max(s.highWaterBytes, s.heldBytes);
  s.highWaterEntries = Math.max(s.highWaterEntries, s.ready.size);
  if (s.entries.get(url) === pending) {
    if (hasCacheCapacity(s, 0, 0)) s.active.add(tpl);
    else s.entries.delete(url);
  }
  notifyTemplatePressure(s);
  return tpl;
}

function disposeCacheState(s: TemplateCacheState): void {
  s.disposed = true;
  for (const settle of s.pressureWaiters.keys()) settle(DISPOSED_ERROR());
  for (const template of s.ready) releaseSceneResources(template.scene);
  s.ready.clear();
  s.active.clear();
  s.refs.clear();
  s.waiters.clear();
  s.pendingOf.clear();
  s.resolved.clear();
  s.templateCharges.clear();
  s.resourceRefs.clear();
  s.resourceOwners.clear();
  s.entries.clear();
  s.heldBytes = 0;
  s.inflightLoads = 0;
}

export interface AshfoxTemplateAcquireOptions extends AshfoxGlbLoadOptions {
  readonly load?: (url: string, signal?: AbortSignal) => Promise<ThreeGltf>;
}

const templateCacheKey = (url: string, skipUrls?: readonly string[]): string =>
  `${url}${skipScopeKey(skipUrls)}`;

// async: a loader that throws synchronously settles like a rejected load.
const invokeTemplateLoad = async (
  loader: AshfoxGltfLoaderLike,
  url: string,
  opts?: AshfoxTemplateAcquireOptions,
  signal?: AbortSignal,
) =>
  opts?.load
    ? opts.load(url, signal)
    : loader.loadScopedAsync
      ? loader.loadScopedAsync(url, opts ? { ...opts, signal } : undefined)
      : loader.loadAsync(url);

export function createTemplateCache(
  loader: AshfoxGltfLoaderLike,
  options: AshfoxTemplateCacheOptions = {},
) {
  loader.register?.(ashfoxSharedTextures.plugin);
  const s = createCacheState(options);
  const maybeReclaim = (tpl: AshfoxTemplate): void => {
    reclaimTemplateEntry(s, tpl);
    notifyTemplatePressure(s);
  };
  const retain = (tpl: AshfoxTemplate): void => {
    if (!s.disposed) s.refs.set(tpl, (s.refs.get(tpl) ?? 0) + 1);
  };
  const release = (tpl: AshfoxTemplate): void => {
    const next = (s.refs.get(tpl) ?? 0) - 1;
    if (next > 0) return void s.refs.set(tpl, next);
    s.refs.delete(tpl);
    maybeReclaim(tpl);
  };
  const load = (url: string, opts?: AshfoxTemplateAcquireOptions): Promise<AshfoxTemplate> => {
    const key = templateCacheKey(url, opts?.skipTextureUrls);
    const hit = s.entries.get(key);
    if (hit) return (touchCacheEntry(s.entries, key, hit), hit);
    ashfoxSharedTextures.trackUrlQuery(url);
    s.inflightLoads += 1;
    const ac = new AbortController();
    const unreserve = () => {
      const waiter = s.waiters.get(pending);
      if (waiter) waiter.ac = undefined;
      s.inflightLoads = Math.max(0, s.inflightLoads - 1);
    };
    const pending: Promise<AshfoxTemplate> = invokeTemplateLoad(loader, url, opts, ac.signal)
      .then(
        (gltf) => (unreserve(), admitLoadedTemplate(s, key, pending, gltf)),
        (err) => (unreserve(), Promise.reject(err)),
      )
      .catch((err) => {
        if (s.entries.get(key) === pending) s.entries.delete(key);
        notifyTemplatePressure(s);
        throw err;
      });
    s.waiters.set(pending, { count: 0, ac });
    s.entries.set(key, pending);
    return pending;
  };
  const acquire = async (
    url: string,
    opts?: AshfoxTemplateAcquireOptions,
  ): Promise<AshfoxTemplate> => {
    if (opts?.signal?.aborted) throw ABORT_ERROR();
    if (s.disposed) throw DISPOSED_ERROR();
    const key = templateCacheKey(url, opts?.skipTextureUrls);
    const start = () => attachTemplateWaiter(s, key, load(url, opts), opts?.signal);
    return s.entries.has(key) ? start() : queueTemplateAcquire(s, key, start, opts?.signal);
  };
  const instantiate = async (
    url: string,
    opts?: AshfoxTemplateAcquireOptions,
  ): Promise<AshfoxInstance> => {
    const template = await acquire(url, opts);
    return { template, root: cloneAshfoxScene(template.scene) };
  };
  const retireEntry = (pending: Promise<AshfoxTemplate> | undefined): void => {
    if (!pending) return;
    const settled = s.resolved.get(pending);
    if (settled) return (s.active.delete(settled), maybeReclaim(settled));
    void pending.then(
      (tpl) => (s.active.delete(tpl), queueMicrotask(() => maybeReclaim(tpl))),
      () => {},
    );
  };
  const invalidate = (url?: string, skipUrls?: readonly string[]): void => {
    if (url !== undefined) {
      const key = templateCacheKey(url, skipUrls);
      const prev = s.entries.get(key);
      s.entries.delete(key);
      retireEntry(prev);
      return notifyTemplatePressure(s);
    }
    for (const prev of s.entries.values()) retireEntry(prev);
    s.entries.clear();
    s.active.clear();
    for (const tpl of [...s.ready]) reclaimTemplateEntry(s, tpl);
    notifyTemplatePressure(s);
  };
  const stats = () => ({
    entries: s.entries.size,
    ready: s.ready.size,
    heldBytes: s.heldBytes,
    highWaterBytes: s.highWaterBytes,
    highWaterEntries: s.highWaterEntries,
    evictions: s.evictions,
    pinnedWaits: s.pinnedWaits,
  });
  return {
    acquire,
    instantiate,
    retain,
    release,
    invalidate,
    dispose: () => disposeCacheState(s),
    size: () => s.entries.size,
    stats,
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
