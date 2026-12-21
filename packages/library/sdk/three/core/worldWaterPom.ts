import {
  atlasSurface,
  bindAtlasLayers,
  bindWorldAtlas,
  terrainPhysicalMaterial,
  hasAtlasBounds,
  installPomMaterialHook,
  pomUniforms,
  unbindAtlasPom,
} from './atlasPom';
import { bindPomTier, refreshPomTier, type BindWorldPomOptions } from './worldPomTier';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualitySpec } from '../../spec/look';
import { TERRAIN_ATLAS_VERSION, validPomDepth } from '../../spec/surface';
import {
  MAX_ASHFOX_SURFACE_LAYERS,
  threeAdapter,
  type TerrainArrayUploadSpec,
  type TerrainAtlasImageSource,
  type ThreeArrayTextureHandle,
} from './adapter';
import {
  getSharedTextureKey,
  getTextureReloadDescriptor,
  isOwnedBitmap,
  isSharedTexture,
  releaseOwnedBitmap,
  releaseTextureImageAfterUpload,
  reloadTextureSource,
  retainOwnedBitmap,
  type OwnedBitmapReloadDescriptor,
} from './assets';
import { collectRootMeshes } from './helpers';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import {
  ASHFOX_SURFACE_CLASS_UNIFORMS,
  packTerrainSurfaceLayerUniforms,
  type AshfoxTerrainSurfaceLayerMeta,
} from './worldSurface';
import {
  acquirePreviewAtlasSession,
  type PreviewAtlasSession,
  type PreviewAtlasSource,
} from '../adapters/v185/previewAtlas';
import {
  MAX_ASHFOX_EMISSIVE_LAYERS,
  packTerrainEmissiveUniforms,
  checkTerrainAtlasGrid,
  type AshfoxTerrainArrayMeta,
  type AshfoxTerrainEmissiveLayer,
} from './worldWaterMath';

interface EmissiveArraySampling {
  readonly grid: readonly [number, number];
  /** Present when emissiveMap has a non-identity UV transform (e.g. KHR_texture_transform). */
  readonly uvTransform?: THREE.Matrix3;
}

interface AshfoxTerrainArrayBundle {
  readonly key?: string;
  readonly pomDepthM: readonly number[];
  readonly base: THREE.DataArrayTexture;
  readonly ormh: THREE.DataArrayTexture | null;
  readonly normal: THREE.DataArrayTexture | null;
  readonly uvScale: number;
  readonly emissiveSampling?: EmissiveArraySampling;
  readonly scatterGrid?: readonly [number, number];
  readonly normalScale?: THREE.Vector2;
  readonly emissiveLayers: readonly AshfoxTerrainEmissiveLayer[];
  readonly surfaceLayers?: readonly THREE.Vector4[];
  readonly previewSession?: PreviewAtlasSession;
  readonly previewRemap?: readonly number[];
}

export interface LeafArrayBinding {
  readonly base: THREE.DataArrayTexture;
  readonly ormh: THREE.DataArrayTexture | null;
  readonly cols: number;
  readonly rows: number;
  readonly tilePx: number;
  readonly key: string;
  readonly hasRough: boolean;
  readonly hasMetal: boolean;
  readonly hasAo: boolean;
  readonly aoIntensity: number;
  readonly previewSession?: PreviewAtlasSession;
  readonly previewRemap?: readonly number[];
}

interface ScatterGridSpec {
  readonly source: readonly [number, number];
  readonly packed: readonly [number, number];
  readonly slots: readonly number[];
}

interface ScatterArrayBundle {
  readonly base: THREE.DataArrayTexture;
  readonly ormh: THREE.DataArrayTexture | null;
  readonly normal: THREE.DataArrayTexture | null;
  readonly grid: ScatterGridSpec;
  readonly emissiveSampling?: EmissiveArraySampling;
  readonly normalScale: THREE.Vector2;
  readonly key: string;
  readonly previewSession?: PreviewAtlasSession;
  readonly previewRemap?: readonly number[];
}

interface RendererSlotState {
  inFlightGen: number;
  failedGen: number;
}

interface RendererContextTracker {
  readonly renderer: THREE.WebGLRenderer;
  readonly slots: Set<TerrainArraySlotRecord>;
  readonly previewSessions: Set<PreviewAtlasSession>;
  readonly onLost: () => void;
  readonly onRestored: () => void;
  dom: EventTarget | null;
  lastGl: WebGLRenderingContext | WebGL2RenderingContext | null;
  generation: number;
  disposed: boolean;
  origDispose: (() => void) | null;
  wrappedDispose: (() => void) | null;
}

interface TerrainArraySlotRecord {
  readonly key: string;
  readonly role: 'terrain_base' | 'terrain_ormh' | 'terrain_normal';
  readonly handle: ThreeArrayTextureHandle;
  readonly meta: AshfoxTerrainArrayMeta;
  readonly srgb: boolean;
  readonly flipY: boolean;
  readonly premultiplyAlpha: boolean;
  readonly unpackAlignment: number;
  readonly version: string;
  readonly srcWidth: number;
  readonly srcHeight: number;
  readonly reloadDesc: OwnedBitmapReloadDescriptor | undefined;
  readonly worldRoot: THREE.Object3D | null | undefined;
  sourceTex: THREE.Texture | null;
  borrowedImage: TerrainAtlasImageSource | null;
  protectedByOther: boolean;
  disposed: boolean;
  readonly rendererStates: WeakMap<THREE.WebGLRenderer, RendererSlotState>;
  readonly trackers: Set<RendererContextTracker>;
}

const rendererTrackers = new WeakMap<THREE.WebGLRenderer, RendererContextTracker>();
const disposedRenderers = new WeakSet<THREE.WebGLRenderer>();

const globalTerrainArrayCache = new WeakMap<object, Map<string, THREE.DataArrayTexture>>();
const slotRecords = new WeakMap<THREE.DataArrayTexture, TerrainArraySlotRecord>();
const materialBundles = new WeakMap<THREE.Material, AshfoxTerrainArrayBundle>();
const leafArrayBundles = new WeakMap<THREE.Material, LeafArrayBinding>();
const scatterArrayBundles = new WeakMap<THREE.Material, ScatterArrayBundle>();
const worldEmissiveBundles = new WeakMap<
  THREE.Object3D,
  Map<string, { readonly bundle: AshfoxTerrainArrayBundle; readonly options?: BindWorldPomOptions }>
>();
const worldScatterBundles = new WeakMap<THREE.Object3D, Map<string, ScatterArrayBundle>>();
const TERRAIN_ATLAS_SLOTS = ['map', 'roughnessMap', 'metalnessMap', 'normalMap'] as const;

function saveWorldBundle<T>(
  table: WeakMap<THREE.Object3D, Map<string, T>>,
  worldRoot: THREE.Object3D | null,
  key: string,
  bundle: T,
): void {
  if (!worldRoot) return;
  let map = table.get(worldRoot);
  if (!map) {
    map = new Map();
    table.set(worldRoot, map);
  }
  map.set(key, bundle);
}

export function getLeafArrayBinding(mat: THREE.Material): LeafArrayBinding | undefined {
  return leafArrayBundles.get(mat);
}

export function copyLeafArrayBinding(src: THREE.Material, dst: THREE.Material): void {
  const binding = leafArrayBundles.get(src);
  if (binding) leafArrayBundles.set(dst, binding);
}

export function isArrayBoundMaterial(mat: THREE.Material): boolean {
  return Boolean(
    (mat.userData as { __ashfoxTerrainArr?: unknown }).__ashfoxTerrainArr ||
    leafArrayBundles.has(mat) ||
    scatterArrayBundles.has(mat) ||
    (mat.userData as { __ashfoxLeafArrKey?: unknown; __ashfoxScatterArrKey?: unknown })
      .__ashfoxLeafArrKey ||
    (mat.userData as { __ashfoxScatterArrKey?: unknown }).__ashfoxScatterArrKey,
  );
}

type AtlasImgLike = CanvasImageSource & {
  readonly data?: ArrayBufferView;
  readonly width?: number;
  readonly height?: number;
  readonly naturalWidth?: number;
  readonly naturalHeight?: number;
  readonly src?: string;
};

function terrainImage(tex: THREE.Texture, meta: AshfoxTerrainArrayMeta) {
  const img = tex.image as AtlasImgLike | undefined;
  const reloadDesc = getTextureReloadDescriptor(tex);
  const width = img?.width ?? img?.naturalWidth ?? reloadDesc?.width ?? 0;
  const height = img?.height ?? img?.naturalHeight ?? reloadDesc?.height ?? 0;
  checkTerrainAtlasGrid(width, height, meta.cols, meta.rows, meta.tilePx, meta.layerCount);
  if (!img && !reloadDesc) throw new Error('Missing terrain atlas image');
  return { tex, img, width, height };
}

function resolveArrCache(
  tex: THREE.Texture,
  worldRoot: THREE.Object3D | null | undefined,
): Map<string, THREE.DataArrayTexture> {
  if (worldRoot) {
    const ud = worldRoot.userData as { __ashfoxArrCache?: Map<string, THREE.DataArrayTexture> };
    return (ud.__ashfoxArrCache ??= new Map<string, THREE.DataArrayTexture>());
  }
  const sourceKey = ((tex as { source?: object }).source ?? tex) as object;
  let cache = globalTerrainArrayCache.get(sourceKey);
  if (!cache) {
    cache = new Map<string, THREE.DataArrayTexture>();
    globalTerrainArrayCache.set(sourceKey, cache);
  }
  return cache;
}

function slotContractMatches(
  rec: TerrainArraySlotRecord,
  meta: AshfoxTerrainArrayMeta,
  srgb: boolean,
  tex: THREE.Texture,
  version: string,
): boolean {
  return (
    rec.meta.cols === meta.cols &&
    rec.meta.rows === meta.rows &&
    rec.meta.tilePx === meta.tilePx &&
    rec.meta.layerCount === meta.layerCount &&
    rec.srgb === srgb &&
    rec.flipY === tex.flipY &&
    rec.premultiplyAlpha === tex.premultiplyAlpha &&
    rec.unpackAlignment === tex.unpackAlignment &&
    rec.version === version
  );
}

function textureVersionId(tex: THREE.Texture, img: AtlasImgLike | undefined): string {
  const sharedKey = getSharedTextureKey(tex);
  // Array textures define their own repeat/mipmap sampling contract, so cache identity tracks the
  // versioned source URL rather than the source 2D glTF sampler suffix.
  if (sharedKey) return sharedKey.split('#', 1)[0]!;
  if (typeof img?.src === 'string' && img.src) {
    return `${img.src}#v${tex.source?.version ?? tex.version}`;
  }
  return `${tex.source?.uuid ?? tex.uuid}#v${tex.source?.version ?? tex.version}`;
}

function buildUploadSpec(
  slot: TerrainArraySlotRecord,
  source: TerrainAtlasImageSource,
): TerrainArrayUploadSpec | null {
  const img = source as AtlasImgLike;
  const width = img.width ?? img.naturalWidth ?? slot.srcWidth;
  const height = img.height ?? img.naturalHeight ?? slot.srcHeight;
  checkTerrainAtlasGrid(
    width,
    height,
    slot.meta.cols,
    slot.meta.rows,
    slot.meta.tilePx,
    slot.meta.layerCount,
  );
  return {
    source,
    srcWidth: width,
    srcHeight: height,
    cols: slot.meta.cols,
    rows: slot.meta.rows,
    tilePx: slot.meta.tilePx,
    layerCount: slot.meta.layerCount,
    srgb: slot.srgb,
    flipY: slot.flipY,
    premultiplyAlpha: slot.premultiplyAlpha,
    unpackAlignment: slot.unpackAlignment,
    version: slot.version,
  };
}

function releaseRendererTracker(tracker: RendererContextTracker): void {
  tracker.slots.clear();
  tracker.previewSessions.clear();
  if (tracker.dom && typeof tracker.dom.removeEventListener === 'function') {
    tracker.dom.removeEventListener('webglcontextlost', tracker.onLost);
    tracker.dom.removeEventListener('webglcontextrestored', tracker.onRestored);
  }
  tracker.dom = null;
  tracker.lastGl = null;
  if (tracker.origDispose && tracker.renderer.dispose === tracker.wrappedDispose) {
    tracker.renderer.dispose = tracker.origDispose;
  }
  tracker.origDispose = null;
  tracker.wrappedDispose = null;
  if (rendererTrackers.get(tracker.renderer) === tracker) {
    rendererTrackers.delete(tracker.renderer);
  }
}

function bindTrackerDom(tracker: RendererContextTracker, dom: EventTarget | null): void {
  if (tracker.dom === dom) return;
  if (tracker.dom && typeof tracker.dom.removeEventListener === 'function') {
    tracker.dom.removeEventListener('webglcontextlost', tracker.onLost);
    tracker.dom.removeEventListener('webglcontextrestored', tracker.onRestored);
  }
  tracker.dom = dom && typeof dom.addEventListener === 'function' ? dom : null;
  if (tracker.dom) {
    tracker.dom.addEventListener('webglcontextlost', tracker.onLost);
    tracker.dom.addEventListener('webglcontextrestored', tracker.onRestored);
  }
}

function handleTrackerRestored(
  tracker: RendererContextTracker,
  renderer: THREE.WebGLRenderer,
): void {
  tracker.generation += 1;
  tracker.lastGl = renderer.getContext?.() ?? null;
  if (tracker.disposed) return;
  for (const active of [...tracker.slots]) {
    if (!active.disposed) uploadSlot(active, renderer);
  }
  for (const session of [...tracker.previewSessions]) {
    session.invalidateRenderer(renderer);
    void session.ensureUploaded(renderer);
  }
}

function installTrackerDispose(
  tracker: RendererContextTracker,
  renderer: THREE.WebGLRenderer,
): void {
  if (typeof renderer.dispose !== 'function') return;
  const origDispose = renderer.dispose;
  const wrappedDispose = function (this: THREE.WebGLRenderer): void {
    if (tracker.disposed) return;
    tracker.disposed = true;
    tracker.generation += 1;
    disposedRenderers.add(renderer);
    for (const active of tracker.slots) active.trackers.delete(tracker);
    releaseRendererTracker(tracker);
    origDispose.call(this);
  };
  tracker.origDispose = origDispose;
  tracker.wrappedDispose = wrappedDispose;
  renderer.dispose = wrappedDispose;
}

function getOrCreateTracker(
  renderer: THREE.WebGLRenderer,
  gl: WebGLRenderingContext | WebGL2RenderingContext,
): RendererContextTracker {
  let tracker = rendererTrackers.get(renderer);
  if (!tracker) {
    const next: RendererContextTracker = {
      renderer,
      slots: new Set(),
      previewSessions: new Set(),
      onLost: () => {
        next.generation += 1;
      },
      onRestored: () => handleTrackerRestored(next, renderer),
      dom: null,
      lastGl: gl,
      generation: 0,
      disposed: false,
      origDispose: null,
      wrappedDispose: null,
    };
    installTrackerDispose(next, renderer);
    rendererTrackers.set(renderer, next);
    tracker = next;
  } else if (tracker.lastGl !== gl) {
    tracker.lastGl = gl;
    tracker.generation += 1;
  }
  bindTrackerDom(tracker, (renderer.domElement ?? null) as EventTarget | null);
  return tracker;
}

function ensureRendererTracker(
  slot: TerrainArraySlotRecord,
  renderer: THREE.WebGLRenderer,
  gl: WebGLRenderingContext | WebGL2RenderingContext,
): RendererContextTracker {
  const tracker = getOrCreateTracker(renderer, gl);
  tracker.slots.add(slot);
  slot.trackers.add(tracker);
  return tracker;
}

function resolvePreviewSession(
  mat: THREE.Material,
  worldRoot: THREE.Object3D | null | undefined,
): PreviewAtlasSession | null {
  const worldUd = worldRoot?.userData as
    | {
        __ashfoxPreviewSession?: PreviewAtlasSession;
        __ashfoxArrCache?: Map<string, THREE.DataArrayTexture>;
      }
    | undefined;
  if (worldUd?.__ashfoxPreviewSession) return worldUd.__ashfoxPreviewSession;
  const source = (mat.userData as { __ashfoxPreviewAtlas?: PreviewAtlasSource } | undefined)
    ?.__ashfoxPreviewAtlas;
  if (!source) return null;
  const session = acquirePreviewAtlasSession(source);
  if (worldUd) {
    worldUd.__ashfoxPreviewSession = session;
    const cache = (worldUd.__ashfoxArrCache ??= new Map());
    const suffix = `|${source.sourceCols}|${source.sourceLayerCount}|${source.tilePx}|`;
    cache.set(`terrain_base${suffix}1`, session.textures.base);
    cache.set(`terrain_ormh${suffix}0`, session.textures.mr);
    cache.set(`terrain_normal${suffix}0`, session.textures.normal);
  }
  return session;
}

function uploadPreviewSession(
  session: PreviewAtlasSession | undefined,
  renderer: THREE.WebGLRenderer,
): void {
  if (!session || disposedRenderers.has(renderer) || typeof renderer?.getContext !== 'function') {
    return;
  }
  const gl = renderer.getContext();
  if (!gl || gl.isContextLost()) return;
  const tracker = getOrCreateTracker(renderer, gl);
  tracker.previewSessions.add(session);
  void session.ensureUploaded(renderer);
}

function buildPreviewRemapUniform(remap: readonly number[]): Int32Array {
  const table = new Int32Array(MAX_ASHFOX_SURFACE_LAYERS).fill(0);
  for (let i = 0; i < Math.min(MAX_ASHFOX_SURFACE_LAYERS, remap.length); i += 1) {
    table[i] = remap[i]! >= 0 ? remap[i]! : 0;
  }
  return table;
}

function remapLayerArray<T>(src: readonly T[], remap: readonly number[], layerCount: number): T[] {
  const out = new Array<T>(layerCount);
  for (let i = 0; i < Math.min(src.length, remap.length); i += 1) {
    const dst = remap[i]!;
    if (dst >= 0 && dst < layerCount) out[dst] = src[i]!;
  }
  return out;
}

function remapSurfaceMeta(
  layers: readonly AshfoxTerrainSurfaceLayerMeta[] | undefined,
  remap: readonly number[],
  layerCount: number,
): readonly AshfoxTerrainSurfaceLayerMeta[] | undefined {
  if (!layers) return undefined;
  return remapLayerArray(layers, remap, layerCount).map((entry) => ({
    ...entry,
    borderLayer: entry.borderLayer >= 0 ? (remap[entry.borderLayer] ?? -1) : -1,
  }));
}

function getRendererSlotState(
  slot: TerrainArraySlotRecord,
  renderer: THREE.WebGLRenderer,
): RendererSlotState {
  let state = slot.rendererStates.get(renderer);
  if (!state) {
    state = { inFlightGen: -1, failedGen: -1 };
    slot.rendererStates.set(renderer, state);
  }
  return state;
}

function canReleaseSourceBitmap(slot: TerrainArraySlotRecord): boolean {
  if (!slot.reloadDesc || !slot.sourceTex || slot.protectedByOther) return false;
  return true;
}

function reportTerrainReloadError(error: unknown): void {
  const reporter = (globalThis as { readonly reportError?: (err: unknown) => void }).reportError;
  if (typeof reporter === 'function') {
    reporter.call(globalThis, error instanceof Error ? error : new Error(String(error)));
  }
}

function isAttemptCurrent(
  slot: TerrainArraySlotRecord,
  tracker: RendererContextTracker,
  startGen: number,
): boolean {
  return !slot.disposed && !tracker.disposed && tracker.generation === startGen;
}

async function reloadAndUploadSlot(
  slot: TerrainArraySlotRecord,
  renderer: THREE.WebGLRenderer,
  tracker: RendererContextTracker,
  state: RendererSlotState,
  startGen: number,
): Promise<void> {
  const desc = slot.reloadDesc;
  if (!desc) return;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await reloadTextureSource(desc);
    if (!isAttemptCurrent(slot, tracker, startGen)) return;
    const gl = renderer.getContext?.();
    if (!gl || gl.isContextLost()) return;
    if (!bitmap) throw new Error(`Terrain texture reload returned no bitmap: ${slot.version}`);
    const spec = buildUploadSpec(slot, bitmap);
    if (!spec || !slot.handle.upload(renderer, spec)) {
      if (!slot.handle.isUploaded(renderer) && !gl.isContextLost()) {
        throw new Error(`Terrain texture upload failed: ${slot.version}`);
      }
      return;
    }
    state.failedGen = -1;
  } catch (err) {
    if (isAttemptCurrent(slot, tracker, startGen)) {
      state.failedGen = startGen;
      reportTerrainReloadError(err);
    }
  } finally {
    if (bitmap) releaseOwnedBitmap(bitmap);
    if (state.inFlightGen === startGen) state.inFlightGen = -1;
  }
}

function uploadSlot(slot: TerrainArraySlotRecord, renderer: THREE.WebGLRenderer): void {
  if (
    slot.disposed ||
    disposedRenderers.has(renderer) ||
    typeof renderer?.getContext !== 'function'
  ) {
    return;
  }
  const gl = renderer.getContext();
  if (!gl || gl.isContextLost()) return;
  if (slot.handle.isUploaded(renderer)) return;
  const tracker = ensureRendererTracker(slot, renderer, gl);
  const state = getRendererSlotState(slot, renderer);
  const liveImg = (slot.sourceTex?.image ?? slot.borrowedImage) as TerrainAtlasImageSource | null;
  if (liveImg) {
    const spec = buildUploadSpec(slot, liveImg);
    if (spec) {
      const wasOwned = isOwnedBitmap(liveImg);
      if (wasOwned) retainOwnedBitmap(liveImg);
      try {
        const uploaded = slot.handle.upload(renderer, spec);
        if (uploaded) state.failedGen = -1;
        if (uploaded && wasOwned && canReleaseSourceBitmap(slot) && slot.sourceTex) {
          releaseTextureImageAfterUpload(slot.sourceTex);
        }
      } finally {
        if (wasOwned) releaseOwnedBitmap(liveImg);
      }
      return;
    }
  }
  if (!slot.reloadDesc) return;
  const gen = tracker.generation;
  if (state.inFlightGen === gen || state.failedGen === gen) return;
  state.inFlightGen = gen;
  void reloadAndUploadSlot(slot, renderer, tracker, state, gen);
}

function uploadBundle(bundle: AshfoxTerrainArrayBundle, renderer: THREE.WebGLRenderer): void {
  if (typeof renderer?.getContext !== 'function') return;
  if (bundle.previewSession) {
    uploadPreviewSession(bundle.previewSession, renderer);
    return;
  }
  const baseRec = slotRecords.get(bundle.base);
  if (baseRec) uploadSlot(baseRec, renderer);
  if (bundle.ormh) {
    const ormhRec = slotRecords.get(bundle.ormh);
    if (ormhRec) uploadSlot(ormhRec, renderer);
  }
  if (bundle.normal) {
    const normRec = slotRecords.get(bundle.normal);
    if (normRec) uploadSlot(normRec, renderer);
  }
}

function installScatterBundleHooks(
  std: THREE.MeshStandardMaterial,
  bundle: ScatterArrayBundle,
  worldRoot: THREE.Object3D | null,
): void {
  const baseRec = slotRecords.get(bundle.base);
  const ormhRec = bundle.ormh ? slotRecords.get(bundle.ormh) : undefined;
  const normRec = bundle.normal ? slotRecords.get(bundle.normal) : undefined;
  scatterArrayBundles.set(std, bundle);
  saveWorldBundle(worldScatterBundles, worldRoot, bundle.key, bundle);
  const uploadScatter = (renderer: THREE.WebGLRenderer) => {
    if (bundle.previewSession) {
      uploadPreviewSession(bundle.previewSession, renderer);
      return;
    }
    if (baseRec) uploadSlot(baseRec, renderer);
    if (ormhRec) uploadSlot(ormhRec, renderer);
    if (normRec) uploadSlot(normRec, renderer);
  };
  const prevBeforeRender = std.onBeforeRender;
  std.onBeforeRender = function (renderer, scene, camera, geometry, material, group) {
    uploadScatter(renderer);
    prevBeforeRender.call(this, renderer, scene, camera, geometry, material, group);
  };
  const hooks = threeAdapter().materialHooks;
  const prev = hooks.read(std);
  hooks.install(std, {
    cacheKey: () => `${prev.cacheKey?.call(std) ?? ''}|ashfoxScArr:${bundle.key}`,
    compile: (shader, renderer) => {
      uploadScatter(renderer);
      prev.compile?.call(std, shader, renderer);
      patchScatterArrayShader(shader, bundle);
    },
  });
  std.needsUpdate = true;
}

function rebindClonedLampMaterial(
  mat: THREE.Material,
  worldRoot: THREE.Object3D | null | undefined,
): void {
  if (!worldRoot) return;
  const std = mat as THREE.MeshStandardMaterial;
  const ud = std.userData as {
    __ashfoxEmissiveArrKey?: string;
    __ashfoxScatterArrKey?: string;
  };
  if (ud.__ashfoxEmissiveArrKey && !materialBundles.has(std)) {
    const saved = worldEmissiveBundles.get(worldRoot)?.get(ud.__ashfoxEmissiveArrKey);
    if (saved) {
      if (saved.bundle.scatterGrid) {
        std.defines = {
          ...std.defines,
          ASHFOX_SCATTER_COLS: saved.bundle.scatterGrid[0],
          ASHFOX_SCATTER_ROWS: saved.bundle.scatterGrid[1],
        };
      }
      installTerrainBundleHooks(std, worldRoot, saved.bundle, saved.options);
    }
  } else if (ud.__ashfoxScatterArrKey && !scatterArrayBundles.has(std)) {
    const saved = worldScatterBundles.get(worldRoot)?.get(ud.__ashfoxScatterArrKey);
    if (saved) installScatterBundleHooks(std, saved, worldRoot);
  }
}

function uploadMaterialArraySlots(
  mat: THREE.Material,
  uploadTex: (tex: THREE.DataArrayTexture | null | undefined) => void,
  renderer: THREE.WebGLRenderer,
  worldRoot?: THREE.Object3D | null,
): void {
  rebindClonedLampMaterial(mat, worldRoot);
  const bundle = materialBundles.get(mat);
  if (bundle) {
    if (bundle.previewSession) uploadPreviewSession(bundle.previewSession, renderer);
    else {
      uploadTex(bundle.base);
      uploadTex(bundle.ormh);
      uploadTex(bundle.normal);
    }
  }
  const leaf = leafArrayBundles.get(mat);
  if (leaf) {
    if (leaf.previewSession) uploadPreviewSession(leaf.previewSession, renderer);
    else {
      uploadTex(leaf.base);
      uploadTex(leaf.ormh);
    }
  }
  const scatter = scatterArrayBundles.get(mat);
  if (scatter) {
    if (scatter.previewSession) uploadPreviewSession(scatter.previewSession, renderer);
    else {
      uploadTex(scatter.base);
      uploadTex(scatter.ormh);
      uploadTex(scatter.normal);
    }
  }
}

/** Uploads every terrain array texture bound under `root` (or cached on `worldRoot`) directly via WebGL2. */
export function uploadTerrainArrayTextures(
  root: THREE.Object3D,
  renderer: THREE.WebGLRenderer,
  worldRoot?: THREE.Object3D | null,
  meshes?: readonly THREE.Mesh[],
): void {
  if (typeof renderer?.getContext !== 'function') return;
  const seen = new Set<THREE.DataArrayTexture>();
  const uploadTex = (tex: THREE.DataArrayTexture | null | undefined) => {
    if (!tex || seen.has(tex)) return;
    seen.add(tex);
    const rec = slotRecords.get(tex);
    if (rec) uploadSlot(rec, renderer);
  };
  for (const mesh of meshes ?? collectRootMeshes(root)) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const mat of mats) if (mat) uploadMaterialArraySlots(mat, uploadTex, renderer, worldRoot);
  }
  const previewSession = (
    worldRoot?.userData as { __ashfoxPreviewSession?: PreviewAtlasSession } | undefined
  )?.__ashfoxPreviewSession;
  if (previewSession) uploadPreviewSession(previewSession, renderer);
  const cache = (
    worldRoot?.userData as { __ashfoxArrCache?: Map<string, THREE.DataArrayTexture> } | undefined
  )?.__ashfoxArrCache;
  if (cache) {
    for (const tex of cache.values()) uploadTex(tex);
  }
}

function markProtectedIfNeeded(
  tex: THREE.DataArrayTexture,
  isProtected: boolean,
): THREE.DataArrayTexture {
  const rec = slotRecords.get(tex);
  if (rec && isProtected) rec.protectedByOther = true;
  return tex;
}

function resolveArrayCacheKey(
  cache: ReadonlyMap<string, THREE.DataArrayTexture>,
  worldRoot: THREE.Object3D | null | undefined,
  slotTag: 'terrain_base' | 'terrain_ormh' | 'terrain_normal',
  meta: AshfoxTerrainArrayMeta,
  srgb: boolean,
  tex: THREE.Texture,
  version: string,
): { readonly key: string; readonly hit?: THREE.DataArrayTexture } {
  const variant = `r:${meta.rows}|f:${tex.flipY ? 1 : 0}|p:${tex.premultiplyAlpha ? 1 : 0}|a:${tex.unpackAlignment}`;
  if (!worldRoot) {
    const key = `${version}|${meta.cols}|${meta.layerCount}|${meta.tilePx}|${srgb ? 1 : 0}|${variant}`;
    return { key, hit: cache.get(key) };
  }
  const baseKey = `${slotTag}|${meta.cols}|${meta.layerCount}|${meta.tilePx}|${srgb ? 1 : 0}`;
  const existing = cache.get(baseKey);
  if (!existing) return { key: baseKey };
  const rec = slotRecords.get(existing);
  if (rec && slotContractMatches(rec, meta, srgb, tex, version)) {
    return { key: baseKey, hit: existing };
  }
  const altKey = `${baseKey}|${variant}|v:${version}`;
  return { key: altKey, hit: cache.get(altKey) };
}

function bindSlotDispose(
  record: TerrainArraySlotRecord,
  cache: Map<string, THREE.DataArrayTexture>,
  tex: THREE.Texture,
): void {
  const onDispose = () => {
    if (record.disposed) return;
    record.disposed = true;
    record.handle.texture.removeEventListener('dispose', onDispose);
    for (const tracker of record.trackers) {
      tracker.slots.delete(record);
      if (tracker.slots.size === 0) releaseRendererTracker(tracker);
    }
    record.trackers.clear();
    if (cache.get(record.key) === record.handle.texture) cache.delete(record.key);
    const owners = (
      record.worldRoot?.userData as { __ashfoxArrOwners?: Map<string, THREE.Texture> }
    )?.__ashfoxArrOwners;
    if (owners?.get(record.key) === tex) owners.delete(record.key);
    record.sourceTex = null;
    record.borrowedImage = null;
    record.handle.dispose();
  };
  record.handle.texture.addEventListener('dispose', onDispose);
}

function buildAshfoxArrayTex(
  image: ReturnType<typeof terrainImage> | undefined,
  meta: AshfoxTerrainArrayMeta,
  srgb: boolean,
  worldRoot: THREE.Object3D | null | undefined,
  slotTag: 'terrain_base' | 'terrain_ormh' | 'terrain_normal',
  protectedResources: ReadonlySet<unknown>,
): THREE.DataArrayTexture | null {
  if (!image) return null;
  const { tex, img, width, height } = image;
  const cache = resolveArrCache(tex, worldRoot);
  const version = textureVersionId(tex, img);
  const isProtected = protectedResources.has(tex) || Boolean(img && protectedResources.has(img));
  const { key, hit } = resolveArrayCacheKey(cache, worldRoot, slotTag, meta, srgb, tex, version);
  if (hit) return markProtectedIfNeeded(hit, isProtected);
  const handle = threeAdapter().materialHooks.createArrayTexture(
    meta.tilePx,
    meta.layerCount,
    srgb,
  );
  const record: TerrainArraySlotRecord = {
    key,
    role: slotTag,
    handle,
    meta: { ...meta },
    srgb,
    flipY: tex.flipY,
    premultiplyAlpha: tex.premultiplyAlpha,
    unpackAlignment: tex.unpackAlignment,
    version,
    srcWidth: width,
    srcHeight: height,
    reloadDesc: getTextureReloadDescriptor(tex),
    worldRoot,
    sourceTex: tex,
    borrowedImage: !img || isOwnedBitmap(img) ? null : (img as TerrainAtlasImageSource),
    protectedByOther: isProtected,
    disposed: false,
    rendererStates: new WeakMap(),
    trackers: new Set(),
  };
  slotRecords.set(handle.texture, record);
  bindSlotDispose(record, cache, tex);
  cache.set(key, handle.texture);
  if (worldRoot) {
    const ud = worldRoot.userData as { __ashfoxArrOwners?: Map<string, THREE.Texture> };
    (ud.__ashfoxArrOwners ??= new Map<string, THREE.Texture>()).set(key, tex);
  }
  return handle.texture;
}

function resolveSurfaceLayerTable(
  layers: readonly AshfoxTerrainSurfaceLayerMeta[] | undefined,
  hasBasinPotential: boolean,
  worldRoot?: THREE.Object3D | null,
): THREE.Vector4[] {
  if (worldRoot) {
    const ud = worldRoot.userData as {
      __ashfoxSurfaceLayerTable?: THREE.Vector4[];
      __ashfoxSurfaceLayerCount?: number;
      __ashfoxSurfaceLayerBasin?: boolean;
    };
    const nextCount = layers?.length ?? 0;
    if (
      ud.__ashfoxSurfaceLayerTable &&
      ud.__ashfoxSurfaceLayerBasin === hasBasinPotential &&
      (ud.__ashfoxSurfaceLayerCount === nextCount || nextCount === 0)
    ) {
      return ud.__ashfoxSurfaceLayerTable;
    }
    const packed = packTerrainSurfaceLayerUniforms(layers, hasBasinPotential);
    ud.__ashfoxSurfaceLayerTable = packed;
    ud.__ashfoxSurfaceLayerCount = nextCount;
    ud.__ashfoxSurfaceLayerBasin = hasBasinPotential;
    return packed;
  }
  return packTerrainSurfaceLayerUniforms(layers, hasBasinPotential);
}

export function injectAshfoxTerrainArrayShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  bundle: AshfoxTerrainArrayBundle,
  waterTuning: WaterTuningSpec = WORLD_WATER_TUNING,
  quality: LookQualitySpec = LOOK_QUALITY_TIERS.balanced,
  sunElevation = { value: 1 },
): void {
  patchTerrainProgram(shader, bundle, { waterTuning, quality, sunElevation });
}

function patchTerrainProgram(
  shader: THREE.WebGLProgramParametersWithUniforms,
  bundle: AshfoxTerrainArrayBundle,
  settings: {
    waterTuning: WaterTuningSpec;
    quality: LookQualitySpec;
    sunElevation: { value: number };
    hasAerialWetness?: boolean;
  },
): void {
  const { waterTuning, quality } = settings;
  const depth = new Float32Array(Math.ceil(MAX_ASHFOX_SURFACE_LAYERS / 4) * 4);
  depth.set(bundle.pomDepthM);
  const packedEmissive = packTerrainEmissiveUniforms(bundle.emissiveLayers);
  const surfaceLayers = bundle.surfaceLayers ?? packTerrainSurfaceLayerUniforms();
  Object.assign(shader.uniforms, {
    uAshfoxTerrainBaseArr: { value: bundle.base },
    uAshfoxTerrainOrmhArr: { value: bundle.ormh ?? bundle.base },
    uAshfoxTerrainNormArr: { value: bundle.normal ?? bundle.base },
    uAshfoxHasOrmhArr: { value: bundle.ormh ? 1 : 0 },
    uAshfoxHasNormArr: { value: bundle.normal ? 1 : 0 },
    uAshfoxPomDepth: { value: depth },
    ...pomUniforms(settings),
    uAshfoxTerrainUvScale: { value: bundle.uvScale },
    uAshfoxEmissiveCount: { value: bundle.emissiveSampling ? 0 : packedEmissive.count },
    uAshfoxEmissiveLayers: { value: Array.from(packedEmissive.layers) },
    uAshfoxEmissiveColors: {
      value: Array.from(
        { length: MAX_ASHFOX_EMISSIVE_LAYERS },
        (_, i) =>
          new THREE.Vector3(
            packedEmissive.colors[i * 3]!,
            packedEmissive.colors[i * 3 + 1]!,
            packedEmissive.colors[i * 3 + 2]!,
          ),
      ),
    },
    uAshfoxSurfaceLayers: { value: surfaceLayers },
    uAshfoxSurfaceClasses: { value: ASHFOX_SURFACE_CLASS_UNIFORMS },
  });
  const patched = threeAdapter().shaders.patchTerrainArray(
    shader.vertexShader,
    shader.fragmentShader,
    waterTuning,
    bundle.ormh ? quality : { ...quality, pomSteps: 0, pomShadowSteps: 0 },
  );
  // 2D atlas slots are detached so Three.js skips redundant 2D uploads; enable array map/normal branches directly.
  let vert = patched.vertexShader;
  let frag = patched.fragmentShader.replace('#ifdef USE_MAP', '#if 1');
  if (bundle.emissiveSampling) {
    const applied = applyEmissiveArrayPatch(
      shader,
      vert,
      frag,
      bundle.emissiveSampling,
      'uAshfoxTerrainBaseArr',
      'textureGrad(uAshfoxTerrainBaseArr, vec3(ashfoxSampleUv, ashfoxArrLayer), ashfoxUvDx, ashfoxUvDy).rgb',
    );
    vert = applied.vert;
    frag = applied.frag;
  }
  if (bundle.normal) {
    frag =
      '#define ASHFOX_TERRAIN_NORM_ARR\n' +
      '#ifndef USE_NORMALMAP_TANGENTSPACE\nuniform vec2 normalScale;\n#endif\n' +
      frag.replaceAll(
        '#ifdef USE_NORMALMAP_TANGENTSPACE',
        '#if defined(USE_NORMALMAP_TANGENTSPACE) || defined(ASHFOX_TERRAIN_NORM_ARR)',
      );
    shader.uniforms.normalScale = { value: bundle.normalScale ?? new THREE.Vector2(1, 1) };
  }
  if (bundle.previewRemap) {
    shader.uniforms.uAshfoxPreviewRemap = { value: buildPreviewRemapUniform(bundle.previewRemap) };
    frag =
      `uniform int uAshfoxPreviewRemap[${MAX_ASHFOX_SURFACE_LAYERS}];\n` +
      frag.replace(
        'float ashfoxArrLayer = clamp(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5), 0.0, float(textureSize(uAshfoxTerrainBaseArr, 0).z - 1));',
        `float ashfoxArrLayer = float(uAshfoxPreviewRemap[clamp(int(floor(vAshfoxTerrainUv1.y * 255.0 + 0.5)), 0, ${bundle.previewRemap.length - 1})]);`,
      );
  }
  shader.vertexShader = vert;
  shader.fragmentShader = settings.hasAerialWetness
    ? '#define ASHFOX_HAS_AERIAL_WETNESS\n' + frag
    : frag;
}

function isPomExcludedNode(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if ((cur.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'horizon')
      return true;
  }
  return false;
}

function detachAndDisposeAtlasSlots(
  std: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
  protectedResources: ReadonlySet<unknown>,
  extraSlots: readonly ('emissiveMap' | 'aoMap')[] = [],
): void {
  const owners = (worldRoot?.userData as { __ashfoxArrOwners?: Map<string, THREE.Texture> })
    ?.__ashfoxArrOwners;
  const ownerSet = new Set(owners?.values() ?? []);
  const slots = [...TERRAIN_ATLAS_SLOTS, ...extraSlots];
  for (const slot of slots) {
    const tex = std[slot];
    if (!tex || !tex.isTexture) continue;
    // Always detach obsolete 2D atlas bindings even when another owner holds disposal rights.
    std[slot] = null;
    if (ownerSet.has(tex) || protectedResources.has(tex)) continue;
    // Owned bitmaps attached to non-shared textures are closed by the texture's dispose listener.
    if (!isSharedTexture(tex)) tex.dispose();
  }
}

function sameAtlasSource(a: THREE.Texture | null | undefined, b: THREE.Texture): boolean {
  if (!a?.isTexture) return false;
  if (a === b || (a.source && a.source === b.source)) return true;
  return (
    textureVersionId(a, a.image as AtlasImgLike | undefined) ===
    textureVersionId(b, b.image as AtlasImgLike | undefined)
  );
}

const IDENTITY_MAT3 = [1, 0, 0, 0, 1, 0, 0, 0, 1] as const;

function readEmissiveSampling(
  std: THREE.MeshStandardMaterial,
  map: THREE.Texture,
  grid: readonly [number, number],
): EmissiveArraySampling | undefined {
  const em = std.emissiveMap;
  if (!em || !sameAtlasSource(em, map) || em.colorSpace !== map.colorSpace) return undefined;
  em.updateMatrix();
  const isIdentity = em.matrix.elements.every((v, i) => v === IDENTITY_MAT3[i]);
  return isIdentity ? { grid } : { grid, uvTransform: em.matrix.clone() };
}

function emissiveSamplingKey(sampling: EmissiveArraySampling | undefined): string {
  if (!sampling) return 'e:0';
  return sampling.uvTransform ? `e:uv:${sampling.uvTransform.elements.join(',')}` : 'e:1';
}

function applyEmissiveArrayPatch(
  shader: THREE.WebGLProgramParametersWithUniforms,
  vert: string,
  frag: string,
  sampling: EmissiveArraySampling,
  samplerName: string,
  identityExpr: string,
  fragUvExpr?: string,
): { vert: string; frag: string } {
  if (!sampling.uvTransform) {
    return {
      vert,
      frag: frag.replace(
        '#include <emissivemap_fragment>',
        `totalEmissiveRadiance *= ${identityExpr};`,
      ),
    };
  }
  shader.uniforms.uAshfoxEmissiveUvTransform = { value: sampling.uvTransform };
  shader.uniforms.uAshfoxEmissiveGrid = {
    value: new THREE.Vector2(sampling.grid[0], sampling.grid[1]),
  };
  const nextVert = fragUvExpr
    ? vert
    : (
        'uniform mat3 uAshfoxEmissiveUvTransform;\nvarying vec2 vAshfoxEmissiveUv;\n' + vert
      ).replace(
        '#include <uv_vertex>',
        '#include <uv_vertex>\nvAshfoxEmissiveUv = (uAshfoxEmissiveUvTransform * vec3(uv, 1.0)).xy;',
      );
  const fragPars = fragUvExpr
    ? 'uniform mat3 uAshfoxEmissiveUvTransform;\nuniform vec2 uAshfoxEmissiveGrid;\n'
    : 'uniform vec2 uAshfoxEmissiveGrid;\nvarying vec2 vAshfoxEmissiveUv;\n';
  const rawExpr = fragUvExpr ?? 'vAshfoxEmissiveUv';
  const body =
    `vec2 ashfoxEmRaw = ${rawExpr};\n` +
    'vec2 ashfoxEmScaled = fract(ashfoxEmRaw) * uAshfoxEmissiveGrid;\n' +
    'vec2 ashfoxEmCell = clamp(floor(ashfoxEmScaled), vec2(0.0), uAshfoxEmissiveGrid - 1.0);\n' +
    'float ashfoxEmLayer = dot(ashfoxEmCell, vec2(1.0, uAshfoxEmissiveGrid.x));\n' +
    'vec2 ashfoxEmLocal = ashfoxEmScaled - ashfoxEmCell;\n' +
    'vec2 ashfoxEmGrad = ashfoxEmRaw * uAshfoxEmissiveGrid;\n' +
    `totalEmissiveRadiance *= textureGrad(${samplerName}, vec3(ashfoxEmLocal, ashfoxEmLayer), dFdx(ashfoxEmGrad), dFdy(ashfoxEmGrad)).rgb;`;
  return {
    vert: nextVert,
    frag: (fragPars + frag).replace('#include <emissivemap_fragment>', body),
  };
}

function findMatchingArraySlot(
  worldRoot: THREE.Object3D | null,
  role: 'terrain_base' | 'terrain_ormh' | 'terrain_normal',
  tex: THREE.Texture | null | undefined,
  srgb: boolean,
): TerrainArraySlotRecord | null {
  if (!worldRoot || !tex?.isTexture) return null;
  const cache = (
    worldRoot.userData as { __ashfoxArrCache?: Map<string, THREE.DataArrayTexture> } | undefined
  )?.__ashfoxArrCache;
  if (!cache?.size) return null;
  const version = textureVersionId(tex, tex.image as AtlasImgLike | undefined);
  for (const arrTex of cache.values()) {
    const rec = slotRecords.get(arrTex);
    if (
      rec &&
      !rec.disposed &&
      rec.role === role &&
      rec.srgb === srgb &&
      rec.version === version &&
      rec.flipY === tex.flipY &&
      rec.premultiplyAlpha === tex.premultiplyAlpha &&
      rec.unpackAlignment === tex.unpackAlignment
    ) {
      return rec;
    }
  }
  return null;
}

const LEAF_ARRAY_FOLIAGE_PARS = `
uniform highp sampler2DArray uAshfoxLeafBaseArr;
uniform vec2 uAshfoxLeafGrid;
varying vec2 vAshfoxLeafUv;
vec4 ashfoxLeafFoliageLevel(vec2 localUv, float layer, float level) {
  return textureLod(uAshfoxLeafBaseArr, vec3(localUv, layer), level);
}
vec4 ashfoxLeafFoliageSample(vec2 atlasUv) {
  vec2 cell = clamp(floor(atlasUv * uAshfoxLeafGrid), vec2(0.0), uAshfoxLeafGrid - 1.0);
  float layer = cell.y * uAshfoxLeafGrid.x + cell.x;
  vec2 localUv = atlasUv * uAshfoxLeafGrid - cell;
  vec2 tileSz = vec2(textureSize(uAshfoxLeafBaseArr, 0).xy);
  vec2 pixels = atlasUv * uAshfoxLeafGrid * tileSz;
  float footprint = max(length(dFdx(pixels)), length(dFdy(pixels)));
  float lod = min(log2(max(footprint, 1.0)), 4.0);
  float lo = floor(lod);
  vec4 a = ashfoxLeafFoliageLevel(localUv, layer, lo);
  vec4 b = ashfoxLeafFoliageLevel(localUv, layer, ceil(lod));
  float coverage = mix(a.a, b.a, lod - lo);
  vec3 rgb = mix(a.rgb * a.a, b.rgb * b.a, lod - lo);
  return vec4(rgb / max(coverage, 0.00001), coverage);
}
`;

export function patchLeafDepthShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  leaf: LeafArrayBinding,
): void {
  shader.uniforms.uAshfoxLeafBaseArr = { value: leaf.base };
  shader.uniforms.uAshfoxLeafGrid = { value: new THREE.Vector2(leaf.cols, leaf.rows) };
  if (leaf.previewRemap) {
    shader.uniforms.uAshfoxLeafRemap = { value: buildPreviewRemapUniform(leaf.previewRemap) };
  }
  const pars = leaf.previewRemap
    ? `uniform int uAshfoxLeafRemap[${MAX_ASHFOX_SURFACE_LAYERS}];\n` +
      LEAF_ARRAY_FOLIAGE_PARS.replace(
        'float layer = cell.y * uAshfoxLeafGrid.x + cell.x;',
        `float layer = float(uAshfoxLeafRemap[clamp(int(cell.y * uAshfoxLeafGrid.x + cell.x), 0, ${leaf.previewRemap.length - 1})]);`,
      )
    : LEAF_ARRAY_FOLIAGE_PARS;
  shader.vertexShader = `varying vec2 vAshfoxLeafUv;\n${shader.vertexShader}`.replace(
    '#include <begin_vertex>',
    '#include <begin_vertex>\nvAshfoxLeafUv = uv;',
  );
  shader.fragmentShader = `${pars}\n${shader.fragmentShader}`.replace(
    '#include <map_fragment>',
    '#include <map_fragment>\ndiffuseColor *= ashfoxLeafFoliageSample(vAshfoxLeafUv);',
  );
}

function patchLeafArrayShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  leaf: LeafArrayBinding,
): void {
  patchLeafDepthShader(shader, leaf);
  if (!leaf.ormh) return;
  shader.uniforms.uAshfoxLeafOrmhArr = { value: leaf.ormh };
  shader.uniforms.uAshfoxLeafAoIntensity = { value: leaf.aoIntensity };
  const layerExpr = leaf.previewRemap
    ? `float(uAshfoxLeafRemap[clamp(int(ashfoxLeafCell.y * uAshfoxLeafGrid.x + ashfoxLeafCell.x), 0, ${leaf.previewRemap.length - 1})])`
    : 'ashfoxLeafCell.y * uAshfoxLeafGrid.x + ashfoxLeafCell.x';
  const sampleOrmh =
    'vec2 ashfoxLeafCell = clamp(floor(vAshfoxLeafUv * uAshfoxLeafGrid), vec2(0.0), uAshfoxLeafGrid - 1.0);\n' +
    `float ashfoxLeafLayer = ${layerExpr};\n` +
    'vec2 ashfoxLeafLocal = vAshfoxLeafUv * uAshfoxLeafGrid - ashfoxLeafCell;\n' +
    'vec2 ashfoxLeafGridUv = vAshfoxLeafUv * uAshfoxLeafGrid;\n' +
    'vec4 ashfoxLeafOrmh = textureGrad(uAshfoxLeafOrmhArr, vec3(ashfoxLeafLocal, ashfoxLeafLayer), dFdx(ashfoxLeafGridUv), dFdy(ashfoxLeafGridUv));\n';
  shader.fragmentShader =
    `uniform highp sampler2DArray uAshfoxLeafOrmhArr;\nuniform float uAshfoxLeafAoIntensity;\n${shader.fragmentShader}`
      .replace(
        '#include <roughnessmap_fragment>',
        `float roughnessFactor = roughness;\n${sampleOrmh}${leaf.hasRough ? 'roughnessFactor *= ashfoxLeafOrmh.g;\n' : ''}`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `float metalnessFactor = metalness;\n${leaf.hasMetal ? 'metalnessFactor *= ashfoxLeafOrmh.b;\n' : ''}`,
      );
  if (leaf.hasAo) {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <aomap_fragment>',
      'float ambientOcclusion = (ashfoxLeafOrmh.r - 1.0) * uAshfoxLeafAoIntensity + 1.0;\n' +
        'reflectedLight.indirectDiffuse *= ambientOcclusion;\n' +
        '#if defined( USE_CLEARCOAT )\nclearcoatSpecularIndirect *= ambientOcclusion;\n#endif\n' +
        '#if defined( USE_SHEEN )\nsheenSpecularIndirect *= ambientOcclusion;\n#endif\n' +
        '#if defined( USE_ENVMAP ) && defined( STANDARD )\nreflectedLight.indirectSpecular *= computeSpecularOcclusion(saturate(dot(geometryNormal, geometryViewDir)), ambientOcclusion, material.roughness);\n#endif\n',
    );
  }
}

function buildLeafBindingFromPreview(
  std: THREE.MeshStandardMaterial,
  previewSession: PreviewAtlasSession,
): LeafArrayBinding {
  const sssGrid = (std.userData as { ashfoxSss?: { grid?: readonly [number, number] } }).ashfoxSss
    ?.grid;
  const hasRough = Boolean(std.roughnessMap);
  const hasMetal = Boolean(std.metalnessMap);
  const hasAo = Boolean(std.aoMap);
  const key = `preview:${previewSession.source.generation}`;
  return {
    base: previewSession.textures.base,
    ormh: previewSession.textures.mr,
    cols: sssGrid?.[0] ?? previewSession.source.sourceCols,
    rows: sssGrid?.[1] ?? previewSession.source.sourceRows,
    tilePx: previewSession.source.tilePx,
    key: `${key}|${key}|${hasRough ? 1 : 0}${hasMetal ? 1 : 0}${hasAo ? 1 : 0}`,
    hasRough,
    hasMetal,
    hasAo,
    aoIntensity: std.aoMapIntensity,
    previewSession,
    ...(!previewSession.source.isIdentity ? { previewRemap: previewSession.source.remap } : {}),
  };
}

function buildLeafBindingFromSlots(
  std: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
): { readonly leaf: LeafArrayBinding; readonly upload: (r: THREE.WebGLRenderer) => void } | null {
  const baseRec = findMatchingArraySlot(worldRoot, 'terrain_base', std.map, true);
  if (!baseRec) return null;
  const ormhSrc = std.roughnessMap ?? std.metalnessMap ?? std.aoMap;
  const ormhRec = ormhSrc ? findMatchingArraySlot(worldRoot, 'terrain_ormh', ormhSrc, false) : null;
  if (
    ormhSrc &&
    (!ormhRec || ormhRec.meta.cols !== baseRec.meta.cols || ormhRec.meta.rows !== baseRec.meta.rows)
  ) {
    return null;
  }
  const hasRough = Boolean(std.roughnessMap && ormhRec);
  const hasMetal = Boolean(std.metalnessMap && ormhRec);
  const hasAo = Boolean(std.aoMap && ormhRec);
  const leaf: LeafArrayBinding = {
    base: baseRec.handle.texture,
    ormh: ormhRec?.handle.texture ?? null,
    cols: baseRec.meta.cols,
    rows: baseRec.meta.rows,
    tilePx: baseRec.meta.tilePx,
    key: `${baseRec.key}|${ormhRec?.key ?? ''}|${hasRough ? 1 : 0}${hasMetal ? 1 : 0}${hasAo ? 1 : 0}`,
    hasRough,
    hasMetal,
    hasAo,
    aoIntensity: std.aoMapIntensity,
  };
  return {
    leaf,
    upload: (renderer) => {
      uploadSlot(baseRec, renderer);
      if (ormhRec) uploadSlot(ormhRec, renderer);
    },
  };
}

function bindLeafBlockArray(
  std: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
  protectedResources: ReadonlySet<unknown>,
): void {
  if (leafArrayBundles.has(std) || !std.map) return;
  const previewSession = resolvePreviewSession(std, worldRoot);
  const resolved = previewSession
    ? {
        leaf: buildLeafBindingFromPreview(std, previewSession),
        upload: (r: THREE.WebGLRenderer) => uploadPreviewSession(previewSession, r),
      }
    : buildLeafBindingFromSlots(std, worldRoot);
  if (!resolved) return;
  const { leaf, upload: uploadLeaf } = resolved;
  leafArrayBundles.set(std, leaf);
  (std.userData as { __ashfoxLeafArrKey?: string }).__ashfoxLeafArrKey = leaf.key;
  detachAndDisposeAtlasSlots(std, worldRoot, protectedResources, leaf.hasAo ? ['aoMap'] : []);
  const prevBeforeRender = std.onBeforeRender;
  std.onBeforeRender = function (renderer, scene, camera, geometry, material, group) {
    uploadLeaf(renderer);
    prevBeforeRender.call(this, renderer, scene, camera, geometry, material, group);
  };
  const hooks = threeAdapter().materialHooks;
  const prev = hooks.read(std);
  hooks.install(std, {
    cacheKey: () => `${prev.cacheKey?.call(std) ?? ''}|ashfoxLeafArr:${leaf.key}`,
    compile: (shader, renderer) => {
      uploadLeaf(renderer);
      prev.compile?.call(std, shader, renderer);
      patchLeafArrayShader(shader, leaf);
    },
  });
  std.needsUpdate = true;
}

function patchScatterArrayShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  bundle: ScatterArrayBundle,
): void {
  const { source, packed, slots } = bundle.grid;
  const valid = (n: number) => Number.isInteger(n) && n > 0 && n <= 255;
  if (
    source.length !== 2 ||
    packed.length !== 2 ||
    !source.every(valid) ||
    !packed.every(valid) ||
    !valid(slots.length) ||
    slots.length > packed[0] * packed[1] ||
    !slots.every((s) => Number.isInteger(s) && s >= 0 && s < source[0] * source[1])
  ) {
    throw new Error('Invalid scatter texture grid');
  }
  const constants = `#define ASHFOX_SC_SRC vec2(${source.join(',')})\n#define ASHFOX_SC_PCK vec2(${packed.join(',')})\n`;
  const table = `const int ashfoxScSlots[${slots.length}] = int[](${slots.join(',')});\n`;
  Object.assign(shader.uniforms, {
    uAshfoxScBaseArr: { value: bundle.base },
    uAshfoxScOrmhArr: { value: bundle.ormh ?? bundle.base },
    uAshfoxScNormArr: { value: bundle.normal ?? bundle.base },
    normalScale: { value: bundle.normalScale },
  });
  const vertPars =
    constants +
    table +
    'flat out vec2 vAshfoxScDelta;\nout vec2 vAshfoxScMapUv;\n#ifdef USE_TANGENT\nvarying vec3 vAshfoxScT;\nvarying vec3 vAshfoxScB;\n#endif\n';
  const vertBody =
    '#include <uv_vertex>\n' +
    'vec2 ashfoxScOrigin = floor(uv * ASHFOX_SC_PCK);\n' +
    'float ashfoxScSlot = float(ashfoxScSlots[int(dot(ashfoxScOrigin, vec2(1.0, ASHFOX_SC_PCK.x)))]);\n' +
    'vAshfoxScDelta = ashfoxScOrigin - vec2(mod(ashfoxScSlot, ASHFOX_SC_SRC.x), floor(ashfoxScSlot / ASHFOX_SC_SRC.x));\n' +
    'vAshfoxScMapUv = round((uv * ASHFOX_SC_PCK - vAshfoxScDelta) / ASHFOX_SC_SRC * 65535.0) / 65535.0;\n' +
    '#ifdef USE_TANGENT\n' +
    'vAshfoxScT = normalize(transformedTangent);\n' +
    'vAshfoxScB = normalize(cross(transformedNormal, vAshfoxScT)) * tangent.w;\n' +
    '#endif\n';
  if (bundle.previewRemap) {
    shader.uniforms.uAshfoxScRemap = { value: buildPreviewRemapUniform(bundle.previewRemap) };
  }
  const scLayerExpr = bundle.previewRemap
    ? `float(uAshfoxScRemap[clamp(int(dot(ashfoxScCell, vec2(1.0, ASHFOX_SC_PCK.x))), 0, ${bundle.previewRemap.length - 1})])`
    : 'dot(ashfoxScCell, vec2(1.0, ASHFOX_SC_PCK.x))';
  const fragPars =
    constants +
    (bundle.previewRemap ? `uniform int uAshfoxScRemap[${MAX_ASHFOX_SURFACE_LAYERS}];\n` : '') +
    'uniform highp sampler2DArray uAshfoxScBaseArr;\n' +
    'uniform highp sampler2DArray uAshfoxScOrmhArr;\n' +
    'uniform highp sampler2DArray uAshfoxScNormArr;\n' +
    '#ifndef USE_NORMALMAP_TANGENTSPACE\nuniform vec2 normalScale;\n#endif\n' +
    'flat in vec2 vAshfoxScDelta;\nin vec2 vAshfoxScMapUv;\n#ifdef USE_TANGENT\nvarying vec3 vAshfoxScT;\nvarying vec3 vAshfoxScB;\n#endif\n';
  const mapBody =
    'vec2 ashfoxScUv = (vAshfoxScMapUv * ASHFOX_SC_SRC + vAshfoxScDelta) / ASHFOX_SC_PCK;\n' +
    'vec2 ashfoxScCell = clamp(floor(ashfoxScUv * ASHFOX_SC_PCK), vec2(0.0), ASHFOX_SC_PCK - 1.0);\n' +
    `float ashfoxScLayer = ${scLayerExpr};\n` +
    'vec2 ashfoxScLocal = ashfoxScUv * ASHFOX_SC_PCK - ashfoxScCell;\n' +
    'vec2 ashfoxScGradUv = vAshfoxScMapUv * ASHFOX_SC_SRC;\n' +
    'vec2 ashfoxScDx = dFdx(ashfoxScGradUv);\n' +
    'vec2 ashfoxScDy = dFdy(ashfoxScGradUv);\n' +
    'vec4 ashfoxScBase = textureGrad(uAshfoxScBaseArr, vec3(ashfoxScLocal, ashfoxScLayer), ashfoxScDx, ashfoxScDy);\n' +
    'diffuseColor *= ashfoxScBase;\n' +
    (bundle.ormh
      ? 'vec4 ashfoxScOrmh = textureGrad(uAshfoxScOrmhArr, vec3(ashfoxScLocal, ashfoxScLayer), ashfoxScDx, ashfoxScDy);\n'
      : '');
  shader.vertexShader = (vertPars + shader.vertexShader).replace('#include <uv_vertex>', vertBody);
  let frag = (fragPars + shader.fragmentShader).replace('#include <map_fragment>', mapBody);
  if (bundle.ormh) {
    frag = frag
      .replace(
        '#include <roughnessmap_fragment>',
        'float roughnessFactor = roughness * ashfoxScOrmh.g;',
      )
      .replace(
        '#include <metalnessmap_fragment>',
        'float metalnessFactor = metalness * ashfoxScOrmh.b;',
      );
  }
  if (bundle.normal) {
    frag = frag.replace(
      '#include <normal_fragment_maps>',
      '#ifdef USE_TANGENT\n' +
        'vec3 ashfoxScMapN = textureGrad(uAshfoxScNormArr, vec3(ashfoxScLocal, ashfoxScLayer), ashfoxScDx, ashfoxScDy).xyz * 2.0 - 1.0;\n' +
        'ashfoxScMapN.xy *= normalScale;\n' +
        'normal = normalize(mat3(normalize(vAshfoxScT), normalize(vAshfoxScB), normal) * ashfoxScMapN);\n' +
        '#endif\n',
    );
  }
  if (bundle.emissiveSampling) {
    frag = applyEmissiveArrayPatch(
      shader,
      shader.vertexShader,
      frag,
      bundle.emissiveSampling,
      'uAshfoxScBaseArr',
      'ashfoxScBase.rgb',
      '(uAshfoxEmissiveUvTransform * vec3(ashfoxScUv, 1.0)).xy',
    ).frag;
  }
  shader.fragmentShader = frag;
}

function finalizeScatterBundle(
  std: THREE.MeshStandardMaterial,
  ud: { ashfoxScatterGrid?: ScatterGridSpec; __ashfoxScatterArrKey?: string },
  bundle: ScatterArrayBundle,
  slotKey: string,
  worldRoot: THREE.Object3D | null,
  protectedResources: ReadonlySet<unknown>,
): void {
  scatterArrayBundles.set(std, bundle);
  delete ud.ashfoxScatterGrid;
  ud.__ashfoxScatterArrKey = bundle.key;
  if (bundle.emissiveSampling) {
    const emUd = ud as {
      __ashfoxEmissiveArrSlot?: string;
      __ashfoxEmissiveArrGrid?: readonly [number, number];
    };
    emUd.__ashfoxEmissiveArrSlot = slotKey;
    emUd.__ashfoxEmissiveArrGrid = bundle.emissiveSampling.grid;
  }
  detachAndDisposeAtlasSlots(
    std,
    worldRoot,
    protectedResources,
    bundle.emissiveSampling ? ['emissiveMap'] : [],
  );
  installScatterBundleHooks(std, bundle, worldRoot);
}

function bindScatterPreviewArray(
  std: THREE.MeshStandardMaterial,
  ud: { ashfoxScatterGrid?: ScatterGridSpec; __ashfoxScatterArrKey?: string },
  grid: ScatterGridSpec,
  previewSession: PreviewAtlasSession,
  worldRoot: THREE.Object3D | null,
  protectedResources: ReadonlySet<unknown>,
): void {
  if (
    previewSession.source.sourceCols !== grid.packed[0] ||
    previewSession.source.sourceRows !== grid.packed[1]
  ) {
    return;
  }
  const emissiveSampling = readEmissiveSampling(std, std.map!, grid.packed);
  const pvKey = `preview:${previewSession.source.generation}`;
  const bundle: ScatterArrayBundle = {
    base: previewSession.textures.base,
    ormh: std.roughnessMap || std.metalnessMap ? previewSession.textures.mr : null,
    normal: std.normalMap ? previewSession.textures.normal : null,
    grid,
    emissiveSampling,
    normalScale: std.normalScale.clone(),
    key: `${pvKey}|${emissiveSamplingKey(emissiveSampling)}|${JSON.stringify(grid)}`,
    previewSession,
    ...(!previewSession.source.isIdentity ? { previewRemap: previewSession.source.remap } : {}),
  };
  finalizeScatterBundle(std, ud, bundle, pvKey, worldRoot, protectedResources);
}

function bindScatterGridArray(
  std: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
  protectedResources: ReadonlySet<unknown>,
): void {
  const ud = std.userData as {
    ashfoxScatterGrid?: ScatterGridSpec;
    __ashfoxScatterArrKey?: string;
  };
  if (scatterArrayBundles.has(std) || !ud.ashfoxScatterGrid || !std.map) return;
  const grid = ud.ashfoxScatterGrid;
  const previewSession = resolvePreviewSession(std, worldRoot);
  if (previewSession) {
    bindScatterPreviewArray(std, ud, grid, previewSession, worldRoot, protectedResources);
    return;
  }
  const baseRec = findMatchingArraySlot(worldRoot, 'terrain_base', std.map, true);
  if (!baseRec || baseRec.meta.cols !== grid.packed[0] || baseRec.meta.rows !== grid.packed[1]) {
    return;
  }
  const ormhSrc = std.roughnessMap ?? std.metalnessMap;
  const ormhRec = ormhSrc ? findMatchingArraySlot(worldRoot, 'terrain_ormh', ormhSrc, false) : null;
  const normRec = std.normalMap
    ? findMatchingArraySlot(worldRoot, 'terrain_normal', std.normalMap, false)
    : null;
  if ((ormhSrc && !ormhRec) || (std.normalMap && !normRec)) return;
  const emissiveSampling = readEmissiveSampling(std, std.map, grid.packed);
  const bundle: ScatterArrayBundle = {
    base: baseRec.handle.texture,
    ormh: ormhRec?.handle.texture ?? null,
    normal: normRec?.handle.texture ?? null,
    grid,
    emissiveSampling,
    normalScale: std.normalScale.clone(),
    key: `${baseRec.key}|${ormhRec?.key ?? ''}|${normRec?.key ?? ''}|${emissiveSamplingKey(emissiveSampling)}|${JSON.stringify(grid)}`,
  };
  finalizeScatterBundle(std, ud, bundle, baseRec.key, worldRoot, protectedResources);
}

function saveTerrainUvKey(
  std: THREE.MeshStandardMaterial,
  target: THREE.MeshStandardMaterial,
): void {
  const map = std.map;
  if (!map?.isTexture) return;
  const ud = target.userData as { __ashfoxTerrainUv?: string };
  ud.__ashfoxTerrainUv = `${map.offset.x},${map.offset.y},${map.repeat.x},${map.repeat.y},${map.center.x},${map.center.y},${map.rotation}`;
}

function installTerrainBundleHooks(
  physical: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
  bundle: AshfoxTerrainArrayBundle,
  options: BindWorldPomOptions | undefined,
): void {
  const ud = physical.userData as Record<string, unknown>;
  const program = bindPomTier(worldRoot, physical, Boolean(bundle.ormh), options);
  ud.__ashfoxTerrainArr = bundle.base;
  ud.__ashfoxPomBound = true;
  materialBundles.set(physical, bundle);
  const prevBeforeRender = physical.onBeforeRender;
  physical.onBeforeRender = function (renderer, scene, camera, geometry, material, group) {
    uploadBundle(bundle, renderer);
    prevBeforeRender.call(this, renderer, scene, camera, geometry, material, group);
  };
  const emTag = bundle.emissiveSampling
    ? bundle.emissiveSampling.uvTransform
      ? '|em:uv'
      : '|em:arr'
    : '';
  installPomMaterialHook(
    physical,
    () => program.tag() + emTag,
    (shader) =>
      patchTerrainProgram(shader, bundle, {
        ...program,
        hasAerialWetness: Boolean(
          (physical.userData as { __ashfoxAerialBound?: boolean }).__ashfoxAerialBound,
        ),
      }),
  );
  // Also trigger direct upload on compile so cloned materials without onBeforeRender upload on first use.
  const prevCompile = physical.onBeforeCompile;
  physical.onBeforeCompile = function (shader, renderer) {
    uploadBundle(bundle, renderer);
    prevCompile.call(this, shader, renderer);
  };
}

function resolveTerrainBundleTextures(
  std: THREE.MeshStandardMaterial,
  normalSrc: THREE.Texture | undefined,
  meta: AshfoxTerrainArrayMeta,
  worldRoot: THREE.Object3D | null,
  protectedResources: ReadonlySet<unknown>,
  previewSession: PreviewAtlasSession | null,
): {
  readonly base: THREE.DataArrayTexture;
  readonly ormh: THREE.DataArrayTexture | null;
  readonly normal: THREE.DataArrayTexture | null;
} | null {
  if (previewSession) {
    const src = previewSession.source;
    if (
      src.sourceCols !== meta.cols ||
      src.sourceRows !== meta.rows ||
      src.tilePx !== meta.tilePx ||
      src.sourceLayerCount !== meta.layerCount
    ) {
      throw new Error('Preview KTX2 array contract does not match terrain material metadata');
    }
    return {
      base: previewSession.textures.base,
      ormh: std.roughnessMap ? previewSession.textures.mr : null,
      normal: normalSrc ? previewSession.textures.normal : null,
    };
  }
  const base = buildAshfoxArrayTex(
    terrainImage(std.map!, meta),
    meta,
    true,
    worldRoot,
    'terrain_base',
    protectedResources,
  );
  if (!base) return null;
  const ormh = std.roughnessMap
    ? buildAshfoxArrayTex(
        terrainImage(std.roughnessMap, meta),
        meta,
        false,
        worldRoot,
        'terrain_ormh',
        protectedResources,
      )
    : null;
  const normal = normalSrc
    ? buildAshfoxArrayTex(
        terrainImage(normalSrc, meta),
        meta,
        false,
        worldRoot,
        'terrain_normal',
        protectedResources,
      )
    : null;
  return { base, ormh, normal };
}

function projectTerrainBundleMeta(
  meta: AshfoxTerrainArrayMeta,
  depths: readonly number[],
  previewSession: PreviewAtlasSession | null,
) {
  const pvRemap =
    previewSession && !previewSession.source.isIdentity ? previewSession.source.remap : undefined;
  if (!pvRemap) {
    return {
      pomDepthM: depths,
      emissiveLayers: meta.emissiveLayers ?? [],
      surfaceMeta: meta.layers,
      previewRemap: undefined,
    };
  }
  const count = previewSession!.source.layerCount;
  return {
    pomDepthM: remapLayerArray(depths, pvRemap, count),
    emissiveLayers: (meta.emissiveLayers ?? [])
      .map((em) => ({ ...em, layer: pvRemap[em.layer] ?? -1 }))
      .filter((em) => em.layer >= 0),
    surfaceMeta: remapSurfaceMeta(meta.layers, pvRemap, count),
    previewRemap: pvRemap,
  };
}

function bindTerrainEmissiveMeta(
  physical: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
  bundleKey: string,
  bundle: AshfoxTerrainArrayBundle,
  options: BindWorldPomOptions | undefined,
): void {
  if (!bundle.emissiveSampling) return;
  const emUd = physical.userData as {
    __ashfoxEmissiveArrKey?: string;
    __ashfoxEmissiveArrSlot?: string;
    __ashfoxEmissiveArrGrid?: readonly [number, number];
  };
  emUd.__ashfoxEmissiveArrKey = bundleKey;
  emUd.__ashfoxEmissiveArrSlot = bundle.previewSession
    ? `terrain_base|${bundle.previewSession.source.sourceCols}|${bundle.previewSession.source.sourceLayerCount}|${bundle.previewSession.source.tilePx}|1`
    : slotRecords.get(bundle.base)?.key;
  emUd.__ashfoxEmissiveArrGrid = bundle.emissiveSampling.grid;
  saveWorldBundle(worldEmissiveBundles, worldRoot, bundleKey, { bundle, options });
}

function bindWorldMaterialPom(
  mat: THREE.Material,
  worldRoot: THREE.Object3D | null,
  options: BindWorldPomOptions | undefined,
  protectedResources: ReadonlySet<unknown>,
): THREE.Material {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.name === 'world_water' || std.name === 'world_horizon') {
    return mat;
  }
  if (refreshPomTier(worldRoot, std, options)) return std;
  const cachedBundle = materialBundles.get(std);
  if (cachedBundle) {
    installTerrainBundleHooks(std, worldRoot, cachedBundle, options);
    return std;
  }
  const meta = (
    std.userData as {
      ashfoxTerrainArray?: AshfoxTerrainArrayMeta & {
        scatter?: boolean;
        cols?: number;
        rows?: number;
        atlasVersion?: number;
        hasBasinPotential?: boolean;
      };
    }
  ).ashfoxTerrainArray;
  if (!meta || !std.map) return mat;
  const depths = meta.pomDepthM;
  if (
    !Array.isArray(depths) ||
    depths.length === 0 ||
    depths.length !== meta.layerCount ||
    depths.length > MAX_ASHFOX_SURFACE_LAYERS ||
    !depths.every(validPomDepth)
  )
    throw new Error('Invalid terrain layer relief depths');
  const normalSrc =
    std.normalMap ??
    (std.userData as { __ashfoxNormalTex?: THREE.Texture } | undefined)?.__ashfoxNormalTex;
  const previewSession = resolvePreviewSession(std, worldRoot);
  const textures = resolveTerrainBundleTextures(
    std,
    normalSrc,
    meta,
    worldRoot,
    protectedResources,
    previewSession,
  );
  if (!textures) return mat;
  const emissiveSampling = readEmissiveSampling(std, std.map, [meta.cols, meta.rows]);
  const projected = projectTerrainBundleMeta(meta, depths, previewSession);
  const bundleKey = `${textures.base.uuid}|${textures.ormh?.uuid ?? ''}|${textures.normal?.uuid ?? ''}|${emissiveSamplingKey(emissiveSampling)}|s:${meta.scatter ? `${meta.cols}x${meta.rows}` : ''}`;
  const bundle: AshfoxTerrainArrayBundle = {
    key: bundleKey,
    pomDepthM: projected.pomDepthM,
    base: textures.base,
    ormh: textures.ormh,
    normal: textures.normal,
    uvScale: meta.uvScale ?? std.map.repeat.x,
    emissiveSampling,
    ...(meta.scatter ? { scatterGrid: [meta.cols, meta.rows] as const } : {}),
    normalScale: std.normalScale.clone(),
    emissiveLayers: projected.emissiveLayers,
    surfaceLayers: resolveSurfaceLayerTable(
      projected.surfaceMeta,
      meta.hasBasinPotential === true || meta.atlasVersion === TERRAIN_ATLAS_VERSION,
      worldRoot,
    ),
    ...(previewSession ? { previewSession } : {}),
    ...(projected.previewRemap ? { previewRemap: projected.previewRemap } : {}),
  };
  const physical = terrainPhysicalMaterial(std);
  saveTerrainUvKey(std, physical);
  if (meta.scatter)
    physical.defines = {
      ...physical.defines,
      ASHFOX_SCATTER_COLS: meta.cols,
      ASHFOX_SCATTER_ROWS: meta.rows,
    };
  bindTerrainEmissiveMeta(physical, worldRoot, bundleKey, bundle, options);
  detachAndDisposeAtlasSlots(
    physical,
    worldRoot,
    protectedResources,
    emissiveSampling ? ['emissiveMap'] : [],
  );
  installTerrainBundleHooks(physical, worldRoot, bundle, options);
  return physical;
}

function bindDeferredArrayConsumers(
  excluded: ReadonlySet<THREE.Material>,
  worldRoot: THREE.Object3D | null,
  protectedResources: ReadonlySet<unknown>,
): void {
  for (const mat of excluded) {
    const std = mat as THREE.MeshStandardMaterial;
    if (!std.isMeshStandardMaterial) continue;
    if (std.name === 'world_leaf_block') bindLeafBlockArray(std, worldRoot, protectedResources);
    else if ((std.userData as { ashfoxScatterGrid?: unknown }).ashfoxScatterGrid) {
      bindScatterGridArray(std, worldRoot, protectedResources);
    }
  }
}

/** Binds atlas relief, terrain array POM and physical surface optics, excluding horizon nodes. */
export function bindWorldRootPom(
  root: THREE.Object3D,
  worldRoot: THREE.Object3D | null = root,
  options?: BindWorldPomOptions,
  meshes?: readonly THREE.Mesh[],
): void {
  const atlas = new Set<THREE.Material>();
  const terrain = new Set<THREE.Material>();
  const pomMeshes = new Set<THREE.Mesh>();
  const excluded = new Set<THREE.Material>();
  const protectedResources = new Set<unknown>();
  for (const mesh of meshes ?? collectRootMeshes(root)) {
    const isExcl = isPomExcludedNode(mesh);
    for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      if (!mat) continue;
      const surface = atlasSurface(mat);
      const isTerrain =
        !surface && Boolean((mat.userData as { ashfoxTerrainArray?: unknown }).ashfoxTerrainArray);
      if (isExcl || !isTerrain) {
        const std = mat as THREE.MeshStandardMaterial;
        for (const slot of TERRAIN_ATLAS_SLOTS) {
          const t = std[slot];
          if (t?.isTexture) protectedResources.add(t).add(t.image);
        }
        const extra = (mat.userData as { __ashfoxNormalTex?: THREE.Texture }).__ashfoxNormalTex;
        if (extra?.isTexture) protectedResources.add(extra).add(extra.image);
      }
      if (isExcl) {
        excluded.add(mat);
        continue;
      }
      if (mat.blending === THREE.AdditiveBlending) continue;
      if (!isTerrain && (!validPomDepth(mat.userData.pomDepthM) || !hasAtlasBounds(mesh))) {
        unbindAtlasPom(mat);
        excluded.add(mat);
        continue;
      }
      if (surface) bindAtlasLayers(mesh, surface);
      (isTerrain ? terrain : atlas).add(mat);
      pomMeshes.add(mesh);
    }
  }
  const replacements = new Map<THREE.Material, THREE.Material>();
  for (const mat of atlas) {
    const source = excluded.has(mat) ? mat.clone() : mat;
    const target = atlasSurface(source)
      ? terrainPhysicalMaterial(source as THREE.MeshStandardMaterial)
      : source;
    if (target !== mat) replacements.set(mat, target);
    bindWorldAtlas(target, root, worldRoot, options);
  }
  for (const mat of terrain) {
    const physical = bindWorldMaterialPom(mat, worldRoot, options, protectedResources);
    if (physical !== mat) replacements.set(mat, physical);
  }
  bindDeferredArrayConsumers(excluded, worldRoot, protectedResources);
  if (!replacements.size) return;
  for (const mesh of pomMeshes) {
    const source = mesh.material;
    if (Array.isArray(source)) {
      const bounded = hasAtlasBounds(mesh);
      const rep = (mat: THREE.Material) =>
        bounded || terrain.has(mat) ? replacements.get(mat) : undefined;
      if (source.some(rep)) mesh.material = source.map((mat) => rep(mat) ?? mat);
    } else {
      const next = replacements.get(source);
      if (next) mesh.material = next;
    }
  }
  for (const mat of replacements.keys()) if (!excluded.has(mat)) mat.dispose();
}
