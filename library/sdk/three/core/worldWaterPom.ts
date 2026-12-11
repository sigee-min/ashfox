import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { threeAdapter, type ThreeProgramHook } from './adapter';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import {
  ASHFOX_SURFACE_CLASS_UNIFORMS,
  packTerrainSurfaceLayerUniforms,
  type AshfoxTerrainSurfaceLayerMeta,
} from './worldSurface';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  MAX_ASHFOX_EMISSIVE_LAYERS,
  packTerrainEmissiveUniforms,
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

function extractAshfoxTexPixels(tex: THREE.Texture): {
  readonly data: Uint8Array | Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
} | null {
  const img = tex.image as
    | (CanvasImageSource & {
        data?: Uint8Array | Uint8ClampedArray;
        width?: number;
        height?: number;
        naturalWidth?: number;
        naturalHeight?: number;
      })
    | undefined;
  const width = img?.width || img?.naturalWidth || 0;
  const height = img?.height || img?.naturalHeight || 0;
  if (!img || width <= 0 || height <= 0) return null;
  if (img.data) return { data: img.data, width, height };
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
  tex: THREE.Texture | null | undefined,
  meta: AshfoxTerrainArrayMeta,
  srgb: boolean,
  worldRoot?: THREE.Object3D | null,
  slotTag?: string,
): THREE.DataArrayTexture | null {
  if (!tex) return null;
  const cache = resolveArrCache(tex, worldRoot);
  const img = tex.image as { src?: string } | undefined;
  const idPart = worldRoot && slotTag ? slotTag : img?.src || tex.uuid;
  const key = `${idPart}|${meta.cols}|${meta.layerCount}|${meta.tilePx}|${srgb ? 1 : 0}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const px = extractAshfoxTexPixels(tex);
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
    !depths.every((d) => Number.isFinite(d) && d > 0)
  )
    throw new Error('Invalid terrain layer relief depths');
  const base = buildAshfoxArrayTex(std.map, meta, true, worldRoot, 'terrain_base');
  if (!base) return null;
  const ormh = buildAshfoxArrayTex(std.roughnessMap, meta, false, worldRoot, 'terrain_ormh');
  const normalSrc =
    std.normalMap ??
    (std.userData as { __ashfoxNormalTex?: THREE.Texture } | undefined)?.__ashfoxNormalTex;
  const normal = buildAshfoxArrayTex(normalSrc, meta, false, worldRoot, 'terrain_normal');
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
): void {
  const packedEmissive = packTerrainEmissiveUniforms(bundle.emissiveLayers);
  const surfaceLayers = bundle.surfaceLayers ?? packTerrainSurfaceLayerUniforms();
  Object.assign(shader.uniforms, {
    uAshfoxTerrainBaseArr: { value: bundle.base },
    uAshfoxTerrainOrmhArr: { value: bundle.ormh ?? bundle.base },
    uAshfoxTerrainNormArr: { value: bundle.normal ?? bundle.base },
    uAshfoxHasOrmhArr: { value: bundle.ormh ? 1 : 0 },
    uAshfoxHasNormArr: { value: bundle.normal ? 1 : 0 },
    uAshfoxPomEnable: ASHFOX_POM_ENABLE_UNIFORM,
    uAshfoxPomScale: { value: waterTuning.pomHeightScale },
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
    quality,
  );
  shader.vertexShader = patched.vertexShader;
  shader.fragmentShader = patched.fragmentShader;
}

function installPomMaterialHook(
  std: THREE.MeshStandardMaterial,
  tag: string,
  inject: (shader: THREE.WebGLProgramParametersWithUniforms) => void,
): void {
  const ud = std.userData as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(ud, '__ashfoxPomBaseCompile')) {
    ud.__ashfoxPomBaseCompile = threeAdapter().materialHooks.read(std).compile;
    ud.__ashfoxPomBaseKey = threeAdapter().materialHooks.read(std).cacheKey;
  }
  const baseCompile = ud.__ashfoxPomBaseCompile as ThreeProgramHook['compile'];
  const baseKey = ud.__ashfoxPomBaseKey as ThreeProgramHook['cacheKey'];
  threeAdapter().materialHooks.install(std, {
    cacheKey: () => `${baseKey ? baseKey.call(std) : ''}|${tag}`,
  });
  threeAdapter().materialHooks.install(std, {
    compile: (shader, r) => {
      if (baseCompile) baseCompile.call(std, shader, r);
      inject(shader);
    },
  });
  std.needsUpdate = true;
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
  for (const slot of ['map', 'roughnessMap', 'metalnessMap', 'normalMap'] as const) {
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

function upgradeTerrainMaterialToPhysical(
  std: THREE.MeshStandardMaterial,
  enableClearcoat: boolean,
): THREE.MeshPhysicalMaterial {
  const targetCoat = enableClearcoat ? 1 : 0;
  if ((std as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) {
    const phys = std as THREE.MeshPhysicalMaterial;
    if (phys.clearcoat !== targetCoat) {
      phys.clearcoat = targetCoat;
      phys.clearcoatRoughness = 0.5;
      phys.needsUpdate = true;
    }
    return phys;
  }
  const phys = new THREE.MeshPhysicalMaterial();
  const savedUd = std.userData;
  std.userData = {};
  try {
    THREE.MeshStandardMaterial.prototype.copy.call(phys, std);
  } finally {
    std.userData = savedUd;
  }
  phys.userData = { ...savedUd };
  if (std.defines) phys.defines = { ...std.defines };
  const hooks = threeAdapter().materialHooks;
  const authored = hooks.read(std);
  if (authored.compile || authored.cacheKey) {
    hooks.install(phys, authored);
  }
  phys.clearcoat = targetCoat;
  phys.clearcoatRoughness = 0.5;
  return phys;
}

function replaceMaterialOnMeshes(
  meshes: readonly THREE.Mesh[],
  prev: THREE.Material,
  next: THREE.Material,
): void {
  for (const mesh of meshes) {
    if (Array.isArray(mesh.material)) {
      let changed = false;
      const updated = mesh.material.map((entry) => {
        if (entry === prev) {
          changed = true;
          return next;
        }
        return entry;
      });
      if (changed) mesh.material = updated;
    } else if (mesh.material === prev) {
      mesh.material = next;
    }
  }
}

function bindWorldMaterialPom(
  mat: THREE.Material,
  meshes: readonly THREE.Mesh[],
  worldRoot: THREE.Object3D | null,
  options?: BindWorldPomOptions,
  protectedTexs: ReadonlySet<THREE.Texture> = new Set(),
  excludedMats: ReadonlySet<THREE.Material> = new Set(),
): void {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.name === 'world_water' || std.name === 'world_horizon') {
    return;
  }
  const waterTuning = options?.waterTuning ?? WORLD_WATER_TUNING;
  const tier: LookQualityTier = options?.quality ?? 'balanced';
  const qualitySpec: LookQualitySpec = LOOK_QUALITY_TIERS[tier];
  const bundle = resolveAshfoxTerrainArray(std, worldRoot);
  if (!bundle) return;
  const phys = upgradeTerrainMaterialToPhysical(std, qualitySpec.surfaceClearcoat);
  if (phys !== std) {
    replaceMaterialOnMeshes(meshes, std, phys);
    if (!excludedMats.has(std)) std.dispose();
  }
  disposeDuplicateAtlasTextures(phys, worldRoot, protectedTexs);
  const ud = phys.userData as Record<string, unknown>;
  if (ud.__ashfoxTerrainArr === bundle.base && ud.__ashfoxTerrainTier === tier) return;
  ud.__ashfoxTerrainArr = bundle.base;
  ud.__ashfoxTerrainTier = tier;
  ud.__ashfoxPomBound = true;
  const tag = tier === 'balanced' ? 'terrainArr' : `terrainArr:${tier}`;
  installPomMaterialHook(phys, tag, (shader) =>
    injectAshfoxTerrainArrayShader(shader, bundle, waterTuning, qualitySpec),
  );
}

/** Binds terrain `Texture2DArray`, physical surface optics, and POM shaders directly on `root` (skipping `world_horizon` only). */
export function bindWorldRootPom(
  root: THREE.Object3D,
  worldRoot: THREE.Object3D | null = root,
  options?: BindWorldPomOptions,
): void {
  const matMeshes = new Map<THREE.Material, THREE.Mesh[]>();
  const excludedMats = new Set<THREE.Material>();
  const protectedTexs = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const excluded = isPomExcludedNode(obj);
    for (const m of mats) {
      if (!m) continue;
      if (excluded) {
        excludedMats.add(m);
      } else if (m.blending !== THREE.AdditiveBlending) {
        let list = matMeshes.get(m);
        if (!list) {
          list = [];
          matMeshes.set(m, list);
        }
        list.push(mesh);
      }
      const isArrMat = Boolean((m.userData as { ashfoxTerrainArray?: unknown }).ashfoxTerrainArray);
      if (excluded || !isArrMat) {
        const std = m as THREE.MeshStandardMaterial;
        if (std.map?.isTexture) protectedTexs.add(std.map);
        if (std.roughnessMap?.isTexture) protectedTexs.add(std.roughnessMap);
        if (std.metalnessMap?.isTexture) protectedTexs.add(std.metalnessMap);
        if (std.normalMap?.isTexture) protectedTexs.add(std.normalMap);
        const normExtra = (m.userData as { __ashfoxNormalTex?: THREE.Texture } | undefined)
          ?.__ashfoxNormalTex;
        if (normExtra?.isTexture) protectedTexs.add(normExtra);
      }
    }
  });
  for (const [m, meshes] of matMeshes) {
    bindWorldMaterialPom(m, meshes, worldRoot, options, protectedTexs, excludedMats);
  }
}
