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
  MAX_ASHFOX_EMISSIVE_LAYERS,
  packTerrainEmissiveUniforms,
  checkTerrainAtlasGrid,
  type AshfoxTerrainArrayMeta,
  type AshfoxTerrainEmissiveLayer,
} from './worldWaterMath';

interface AshfoxTerrainArrayBundle {
  readonly pomDepthM: readonly number[];
  readonly base: THREE.DataArrayTexture;
  readonly ormh: THREE.DataArrayTexture | null;
  readonly normal: THREE.DataArrayTexture | null;
  readonly uvScale: number;
  readonly hasNormalMap?: boolean;
  readonly normalScale?: THREE.Vector2;
  readonly emissiveLayers: readonly AshfoxTerrainEmissiveLayer[];
  readonly surfaceLayers?: readonly THREE.Vector4[];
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
  reloading: Promise<void> | null;
  disposed: boolean;
  readonly restoreListeners: Map<EventTarget, () => void>;
}

const globalTerrainArrayCache = new WeakMap<object, Map<string, THREE.DataArrayTexture>>();
const slotRecords = new WeakMap<THREE.DataArrayTexture, TerrainArraySlotRecord>();
const materialBundles = new WeakMap<THREE.Material, AshfoxTerrainArrayBundle>();
const TERRAIN_ATLAS_SLOTS = ['map', 'roughnessMap', 'metalnessMap', 'normalMap'] as const;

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

function attachContextRestoreListener(
  slot: TerrainArraySlotRecord,
  renderer: THREE.WebGLRenderer,
): void {
  const dom = renderer.domElement;
  if (!dom || typeof dom.addEventListener !== 'function' || slot.restoreListeners.has(dom)) return;
  const onRestore = () => {
    if (!slot.disposed) uploadSlot(slot, renderer);
  };
  slot.restoreListeners.set(dom, onRestore);
  dom.addEventListener('webglcontextrestored', onRestore);
}

function canReleaseSourceBitmap(slot: TerrainArraySlotRecord): boolean {
  if (!slot.reloadDesc || !slot.sourceTex || slot.protectedByOther) return false;
  return true;
}

async function reloadAndUploadSlot(
  slot: TerrainArraySlotRecord,
  renderer: THREE.WebGLRenderer,
): Promise<void> {
  const desc = slot.reloadDesc;
  if (!desc) return;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await reloadTextureSource(desc);
    if (!bitmap || slot.disposed) return;
    const gl = renderer.getContext?.();
    if (!gl || gl.isContextLost()) return;
    const spec = buildUploadSpec(slot, bitmap);
    if (spec) slot.handle.upload(renderer, spec);
  } finally {
    if (bitmap) releaseOwnedBitmap(bitmap);
    slot.reloading = null;
  }
}

function uploadSlot(slot: TerrainArraySlotRecord, renderer: THREE.WebGLRenderer): void {
  if (slot.disposed || typeof renderer?.getContext !== 'function') return;
  const gl = renderer.getContext();
  if (!gl || gl.isContextLost()) return;
  if (slot.handle.isUploaded(renderer)) return;
  attachContextRestoreListener(slot, renderer);
  const liveImg = (slot.sourceTex?.image ?? slot.borrowedImage) as TerrainAtlasImageSource | null;
  if (liveImg) {
    const spec = buildUploadSpec(slot, liveImg);
    if (spec) {
      const wasOwned = isOwnedBitmap(liveImg);
      if (wasOwned) retainOwnedBitmap(liveImg);
      try {
        const uploaded = slot.handle.upload(renderer, spec);
        if (uploaded && wasOwned && canReleaseSourceBitmap(slot) && slot.sourceTex) {
          releaseTextureImageAfterUpload(slot.sourceTex);
        }
      } finally {
        if (wasOwned) releaseOwnedBitmap(liveImg);
      }
      return;
    }
  }
  if (slot.reloadDesc && !slot.reloading) {
    slot.reloading = reloadAndUploadSlot(slot, renderer);
  }
}

function uploadBundle(bundle: AshfoxTerrainArrayBundle, renderer: THREE.WebGLRenderer): void {
  if (typeof renderer?.getContext !== 'function') return;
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
    for (const mat of mats) {
      if (!mat) continue;
      const bundle = materialBundles.get(mat);
      if (bundle) {
        uploadTex(bundle.base);
        uploadTex(bundle.ormh);
        uploadTex(bundle.normal);
      }
    }
  }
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
    for (const [dom, listener] of record.restoreListeners) {
      dom.removeEventListener('webglcontextrestored', listener);
    }
    record.restoreListeners.clear();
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
    reloading: null,
    disposed: false,
    restoreListeners: new Map(),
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
    uAshfoxEmissiveCount: { value: packedEmissive.count },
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
  let frag = patched.fragmentShader.replace('#ifdef USE_MAP', '#if 1');
  if (bundle.normal && bundle.hasNormalMap !== false) {
    frag =
      '#define ASHFOX_TERRAIN_NORM_ARR\n' +
      '#ifndef USE_NORMALMAP_TANGENTSPACE\nuniform vec2 normalScale;\n#endif\n' +
      frag.replaceAll(
        '#ifdef USE_NORMALMAP_TANGENTSPACE',
        '#if defined(USE_NORMALMAP_TANGENTSPACE) || defined(ASHFOX_TERRAIN_NORM_ARR)',
      );
    shader.uniforms.normalScale = { value: bundle.normalScale ?? new THREE.Vector2(1, 1) };
  }
  shader.vertexShader = patched.vertexShader;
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
): void {
  const owners = (worldRoot?.userData as { __ashfoxArrOwners?: Map<string, THREE.Texture> })
    ?.__ashfoxArrOwners;
  const ownerSet = new Set(owners?.values() ?? []);
  for (const slot of TERRAIN_ATLAS_SLOTS) {
    const tex = std[slot];
    if (!tex || !tex.isTexture) continue;
    // Always detach obsolete 2D atlas bindings even when another owner holds disposal rights.
    std[slot] = null;
    if (ownerSet.has(tex) || protectedResources.has(tex)) continue;
    // Owned bitmaps attached to non-shared textures are closed by the texture's dispose listener.
    if (!isSharedTexture(tex)) tex.dispose();
  }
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
  installPomMaterialHook(physical, program.tag, (shader) =>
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
  const base = buildAshfoxArrayTex(
    terrainImage(std.map, meta),
    meta,
    true,
    worldRoot,
    'terrain_base',
    protectedResources,
  );
  if (!base) return mat;
  const bundle: AshfoxTerrainArrayBundle = {
    pomDepthM: depths,
    base,
    ormh: std.roughnessMap
      ? buildAshfoxArrayTex(
          terrainImage(std.roughnessMap, meta),
          meta,
          false,
          worldRoot,
          'terrain_ormh',
          protectedResources,
        )
      : null,
    normal: normalSrc
      ? buildAshfoxArrayTex(
          terrainImage(normalSrc, meta),
          meta,
          false,
          worldRoot,
          'terrain_normal',
          protectedResources,
        )
      : null,
    uvScale: meta.uvScale ?? std.map.repeat.x,
    hasNormalMap: Boolean(std.normalMap),
    normalScale: std.normalScale.clone(),
    emissiveLayers: meta.emissiveLayers ?? [],
    surfaceLayers: resolveSurfaceLayerTable(
      meta.layers,
      meta.hasBasinPotential === true || meta.atlasVersion === TERRAIN_ATLAS_VERSION,
      worldRoot,
    ),
  };
  const physical = terrainPhysicalMaterial(std);
  saveTerrainUvKey(std, physical);
  if (meta.scatter)
    physical.defines = {
      ...physical.defines,
      ASHFOX_SCATTER_COLS: meta.cols,
      ASHFOX_SCATTER_ROWS: meta.rows,
    };
  detachAndDisposeAtlasSlots(physical, worldRoot, protectedResources);
  installTerrainBundleHooks(physical, worldRoot, bundle, options);
  return physical;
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
