import { bindAtlasPom, hasAtlasBounds, installPomMaterialHook, unbindAtlasPom } from './atlasPom';
import { bindPomTier, refreshPomTier } from './worldPomTier';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { validPomDepth } from '../../spec/surface';
import { MAX_ASHFOX_SURFACE_LAYERS, threeAdapter } from './adapter';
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
  sliceAtlasToArrayBuffer,
  type AshfoxTerrainArrayMeta,
  type AshfoxTerrainEmissiveLayer,
} from './worldWaterMath';

interface AshfoxTerrainArrayBundle {
  readonly pomDepthM: readonly number[];
  readonly base: THREE.DataArrayTexture;
  readonly ormh: THREE.DataArrayTexture | null;
  readonly normal: THREE.DataArrayTexture | null;
  readonly uvScale: number;
  readonly emissiveLayers: readonly AshfoxTerrainEmissiveLayer[];
  readonly surfaceLayers?: readonly THREE.Vector4[];
}

interface BindWorldPomOptions {
  readonly sunElevation?: { value: number };
  readonly waterTuning?: WaterTuningSpec;
  readonly quality?: LookQualityTier;
}

const globalTerrainArrayCache = new WeakMap<object, Map<string, THREE.DataArrayTexture>>();
let scratchCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;

function getScratch2dContext(
  width: number,
  height: number,
): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    if (!(scratchCanvas instanceof OffscreenCanvas)) {
      scratchCanvas = new OffscreenCanvas(width, height);
    } else if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
      scratchCanvas.width = width;
      scratchCanvas.height = height;
    }
    const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.clearRect(0, 0, width, height);
      return ctx;
    }
  }
  if (typeof document === 'undefined') return null;
  if (!(scratchCanvas instanceof HTMLCanvasElement))
    scratchCanvas = document.createElement('canvas');
  if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }
  const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, width, height);
  return ctx;
}

function terrainImage(tex: THREE.Texture, meta: AshfoxTerrainArrayMeta) {
  const img = tex.image as
    | (CanvasImageSource & {
        data?: Uint8Array | Uint8ClampedArray;
        width?: number;
        height?: number;
        naturalWidth?: number;
        naturalHeight?: number;
      })
    | undefined;
  const width = img?.width ?? img?.naturalWidth ?? 0;
  const height = img?.height ?? img?.naturalHeight ?? 0;
  checkTerrainAtlasGrid(width, height, meta.cols, meta.rows, meta.tilePx, meta.layerCount);
  if (!img) throw new Error('Missing terrain atlas image');
  return { tex, img, width, height };
}

function extractAshfoxTexPixels({ img, width, height }: ReturnType<typeof terrainImage>) {
  const data = img.data;
  if (data) return { data, width, height };
  const ctx = getScratch2dContext(width, height);
  if (!ctx) return null;
  ctx.drawImage(img, 0, 0, width, height);
  return { data: ctx.getImageData(0, 0, width, height).data, width, height };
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

function buildAshfoxArrayTex(
  image: ReturnType<typeof terrainImage> | undefined,
  meta: AshfoxTerrainArrayMeta,
  srgb: boolean,
  worldRoot?: THREE.Object3D | null,
  slotTag?: string,
): THREE.DataArrayTexture | null {
  if (!image) return null;
  const { tex } = image;
  const cache = resolveArrCache(tex, worldRoot);
  const img = tex.image as { src?: string } | undefined;
  const idPart = worldRoot && slotTag ? slotTag : img?.src || tex.uuid;
  const key = `${idPart}|${meta.cols}|${meta.layerCount}|${meta.tilePx}|${srgb ? 1 : 0}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const px = extractAshfoxTexPixels(image);
  if (!px) return null;
  const buf = sliceAtlasToArrayBuffer(
    px.data,
    px.width,
    px.height,
    meta.cols,
    meta.tilePx,
    meta.layerCount,
  );
  const arr = threeAdapter().materialHooks.createArrayTexture(buf, meta.tilePx, meta.layerCount);
  arr.format = THREE.RGBAFormat;
  arr.type = THREE.UnsignedByteType;
  arr.wrapS = THREE.RepeatWrapping;
  arr.wrapT = THREE.RepeatWrapping;
  arr.minFilter = THREE.LinearMipmapLinearFilter;
  arr.magFilter = THREE.LinearFilter;
  arr.generateMipmaps = true;
  arr.anisotropy = 8;
  threeAdapter().renderer.setColorSpace(arr, srgb);
  arr.needsUpdate = true;
  cache.set(key, arr);
  if (worldRoot && slotTag) {
    const ud = worldRoot.userData as { __ashfoxArrOwners?: Map<string, THREE.Texture> };
    (ud.__ashfoxArrOwners ??= new Map<string, THREE.Texture>()).set(key, tex);
  }
  return arr;
}

function resolveSurfaceLayerTable(
  layers: readonly AshfoxTerrainSurfaceLayerMeta[] | undefined,
  worldRoot?: THREE.Object3D | null,
): THREE.Vector4[] {
  if (worldRoot) {
    const ud = worldRoot.userData as {
      __ashfoxSurfaceLayerTable?: THREE.Vector4[];
      __ashfoxSurfaceLayerCount?: number;
    };
    const nextCount = layers?.length ?? 0;
    if (
      ud.__ashfoxSurfaceLayerTable &&
      (ud.__ashfoxSurfaceLayerCount === nextCount || nextCount === 0)
    ) {
      return ud.__ashfoxSurfaceLayerTable;
    }
    const packed = packTerrainSurfaceLayerUniforms(layers);
    ud.__ashfoxSurfaceLayerTable = packed;
    ud.__ashfoxSurfaceLayerCount = nextCount;
    return packed;
  }
  return packTerrainSurfaceLayerUniforms(layers);
}

export function resolveAshfoxTerrainArray(
  std: THREE.MeshStandardMaterial,
  worldRoot?: THREE.Object3D | null,
): AshfoxTerrainArrayBundle | null {
  const meta = (std.userData as { ashfoxTerrainArray?: AshfoxTerrainArrayMeta } | undefined)
    ?.ashfoxTerrainArray;
  if (!meta || !std.map) return null;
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
  const baseImage = terrainImage(std.map, meta);
  const ormhImage = std.roughnessMap ? terrainImage(std.roughnessMap, meta) : undefined;
  const normalImage = normalSrc ? terrainImage(normalSrc, meta) : undefined;
  const base = buildAshfoxArrayTex(baseImage, meta, true, worldRoot, 'terrain_base');
  if (!base) return null;
  const ormh = buildAshfoxArrayTex(ormhImage, meta, false, worldRoot, 'terrain_ormh');
  const normal = buildAshfoxArrayTex(normalImage, meta, false, worldRoot, 'terrain_normal');
  const surfaceLayers = resolveSurfaceLayerTable(meta.layers, worldRoot);
  return {
    pomDepthM: depths,
    base,
    ormh,
    normal,
    uvScale: meta.uvScale ?? std.map.repeat.x,
    emissiveLayers: meta.emissiveLayers ?? [],
    surfaceLayers,
  };
}

export function injectAshfoxTerrainArrayShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  bundle: AshfoxTerrainArrayBundle,
  waterTuning: WaterTuningSpec = WORLD_WATER_TUNING,
  quality: LookQualitySpec = LOOK_QUALITY_TIERS.balanced,
  sunElevation = { value: 1 },
): void {
  const depth = new Float32Array(MAX_ASHFOX_SURFACE_LAYERS);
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
    uAshfoxSunElevation: sunElevation,
    uAshfoxPomFadeStart: { value: waterTuning.pomFadeStartM },
    uAshfoxPomFadeEnd: { value: waterTuning.pomFadeEndM },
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
  shader.vertexShader = patched.vertexShader;
  shader.fragmentShader = patched.fragmentShader;
}

function isPomExcludedNode(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    const role = (cur.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole;
    if (role === 'horizon') return true;
  }
  return false;
}

function findOwnerBaseTex(owners: Map<string, THREE.Texture>): THREE.Texture | null {
  for (const [key, val] of owners) {
    if (key.startsWith('terrain_base|')) return val;
  }
  return null;
}

function retainMapWithUvTransform(
  src: THREE.Texture,
  ownerBase: THREE.Texture | null,
): THREE.Texture | null {
  if (!ownerBase) return null;
  if (
    src.offset.x === ownerBase.offset.x &&
    src.offset.y === ownerBase.offset.y &&
    src.repeat.x === ownerBase.repeat.x &&
    src.repeat.y === ownerBase.repeat.y &&
    src.center.x === ownerBase.center.x &&
    src.center.y === ownerBase.center.y &&
    src.rotation === ownerBase.rotation &&
    src.channel === ownerBase.channel
  ) {
    return ownerBase;
  }
  const proxy = ownerBase.clone();
  proxy.offset.copy(src.offset);
  proxy.repeat.copy(src.repeat);
  proxy.center.copy(src.center);
  proxy.rotation = src.rotation;
  proxy.channel = src.channel;
  proxy.matrixAutoUpdate = true;
  return proxy;
}

const TERRAIN_ATLAS_SLOTS = ['map', 'roughnessMap', 'metalnessMap', 'normalMap'] as const;

function disposeDuplicateAtlasTextures(
  std: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
  protectedTexs: ReadonlySet<THREE.Texture>,
): void {
  if (!worldRoot) return;
  const owners = (worldRoot.userData as { __ashfoxArrOwners?: Map<string, THREE.Texture> })
    .__ashfoxArrOwners;
  if (!owners || owners.size === 0) return;
  const ownerSet = new Set(owners.values());
  const ownerBase = findOwnerBaseTex(owners);
  for (const slot of TERRAIN_ATLAS_SLOTS) {
    const tex = std[slot];
    if (!tex || !tex.isTexture || ownerSet.has(tex) || protectedTexs.has(tex)) continue;
    if (slot === 'map') {
      const nextMap = retainMapWithUvTransform(tex, ownerBase);
      if (nextMap) std.map = nextMap;
    } else {
      std[slot] = null;
    }
    const img = tex.image as { close?: () => void } | undefined;
    if (!ownerBase || tex.source !== ownerBase.source) {
      if (typeof img?.close === 'function') img.close();
      tex.dispose();
    }
    if (slot === 'map' && !ownerBase) std.map = null;
  }
}

function terrainPhysicalMaterial(std: THREE.MeshStandardMaterial): THREE.MeshPhysicalMaterial {
  const physical = std as THREE.MeshPhysicalMaterial;
  if (physical.isMeshPhysicalMaterial) {
    physical.clearcoat = 0;
    return physical;
  }
  const next = new THREE.MeshPhysicalMaterial();
  const defines = next.defines;
  // Atlas metadata can hold runtime textures. Copy the standard fields without
  // serializing userData, then retain its runtime references.
  const source = Object.create(std, { userData: { value: {} } }) as THREE.MeshStandardMaterial;
  THREE.MeshStandardMaterial.prototype.copy.call(next, source);
  next.userData = { ...std.userData };
  next.defines = { ...std.defines, ...defines };
  const hooks = threeAdapter().materialHooks;
  hooks.install(next, hooks.read(std));
  return next;
}

function bindWorldMaterialPom(
  mat: THREE.Material,
  worldRoot: THREE.Object3D | null,
  options: BindWorldPomOptions | undefined,
  protectedTexs: ReadonlySet<THREE.Texture>,
): THREE.Material {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.name === 'world_water' || std.name === 'world_horizon') {
    return mat;
  }
  const waterTuning = options?.waterTuning ?? WORLD_WATER_TUNING;
  const tier: LookQualityTier = options?.quality ?? 'balanced';
  if (refreshPomTier(worldRoot, std, tier)) return std;
  const bundle = resolveAshfoxTerrainArray(std, worldRoot);
  if (!bundle) return std;
  const physical = terrainPhysicalMaterial(std);
  disposeDuplicateAtlasTextures(physical, worldRoot, protectedTexs);
  const ud = physical.userData as Record<string, unknown>;
  const program = bindPomTier(worldRoot, physical, Boolean(bundle.ormh), tier);
  ud.__ashfoxTerrainArr = bundle.base;
  ud.__ashfoxPomBound = true;
  installPomMaterialHook(physical, program.tag, (shader) =>
    injectAshfoxTerrainArrayShader(
      shader,
      bundle,
      waterTuning,
      program.quality(),
      options?.sunElevation,
    ),
  );
  return physical;
}

interface TerrainMaterialUses {
  readonly atlas: Set<THREE.Material>;
  readonly terrain: Set<THREE.Material>;
  readonly meshes: Set<THREE.Mesh>;
  readonly excluded: Set<THREE.Material>;
  readonly protectedTextures: Set<THREE.Texture>;
}

function applyReplacements(
  uses: TerrainMaterialUses,
  replacements: Map<THREE.Material, THREE.Material>,
) {
  if (!replacements.size) return;
  for (const mesh of uses.meshes) {
    const source = mesh.material;
    if (Array.isArray(source)) {
      const bounded = hasAtlasBounds(mesh);
      const replacement = (mat: THREE.Material) =>
        bounded || uses.terrain.has(mat) ? replacements.get(mat) : undefined;
      if (source.some(replacement)) mesh.material = source.map((mat) => replacement(mat) ?? mat);
    } else {
      const next = replacements.get(source);
      if (next) mesh.material = next;
    }
  }
  for (const mat of replacements.keys()) if (!uses.excluded.has(mat)) mat.dispose();
}

function collectProtectedTextures(mat: THREE.Material, textures: Set<THREE.Texture>): void {
  const std = mat as THREE.MeshStandardMaterial;
  for (const slot of TERRAIN_ATLAS_SLOTS) {
    const texture = std[slot];
    if (texture?.isTexture) textures.add(texture);
  }
  const extraNormal = (mat.userData as { __ashfoxNormalTex?: THREE.Texture }).__ashfoxNormalTex;
  if (extraNormal?.isTexture) textures.add(extraNormal);
}

function collectMaterialUse(
  uses: TerrainMaterialUses,
  mesh: THREE.Mesh,
  mat: THREE.Material,
  excluded: boolean,
): void {
  const isTerrain = Boolean((mat.userData as { ashfoxTerrainArray?: unknown }).ashfoxTerrainArray);
  if (excluded || !isTerrain) collectProtectedTextures(mat, uses.protectedTextures);
  if (excluded) {
    uses.excluded.add(mat);
    return;
  }
  if (mat.blending === THREE.AdditiveBlending) return;
  if (!isTerrain && (!validPomDepth(mat.userData.pomDepthM) || !hasAtlasBounds(mesh))) {
    unbindAtlasPom(mat);
    uses.excluded.add(mat);
    return;
  }
  const group = isTerrain ? uses.terrain : uses.atlas;
  group.add(mat);
  uses.meshes.add(mesh);
}

function collectTerrainMaterialUses(root: THREE.Object3D): TerrainMaterialUses {
  const uses: TerrainMaterialUses = {
    atlas: new Set(),
    terrain: new Set(),
    meshes: new Set(),
    excluded: new Set(),
    protectedTextures: new Set(),
  };
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const excluded = isPomExcludedNode(obj);
    for (const mat of materials) {
      if (mat) collectMaterialUse(uses, mesh, mat, excluded);
    }
  });
  return uses;
}

/** Binds atlas relief, terrain array POM and physical surface optics, excluding horizon nodes. */
export function bindWorldRootPom(
  root: THREE.Object3D,
  worldRoot: THREE.Object3D | null = root,
  options?: BindWorldPomOptions,
): void {
  const uses = collectTerrainMaterialUses(root);
  const replacements = new Map<THREE.Material, THREE.Material>();
  for (const mat of uses.atlas) {
    const target = uses.excluded.has(mat) ? mat.clone() : mat;
    if (target !== mat) replacements.set(mat, target);
    bindAtlasPom(target, options);
  }
  for (const mat of uses.terrain) {
    const physical = bindWorldMaterialPom(mat, worldRoot, options, uses.protectedTextures);
    if (physical !== mat) replacements.set(mat, physical);
  }
  applyReplacements(uses, replacements);
}
