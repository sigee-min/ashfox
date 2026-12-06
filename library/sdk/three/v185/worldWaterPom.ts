import * as THREE from 'three';
import {
  SDK_DEFAULT_WATER_TUNING,
  type AshfoxWaterTuningSpec,
} from './tuning';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  buildTerrainOrientMask,
  patchThreePomShaderSource,
  patchThreeTerrainArrayShaderSource,
  sliceAtlasToArrayBuffer,
  type AshfoxTerrainArrayMeta,
} from './worldWaterMath';

export interface AshfoxTerrainArrayBundle {
  readonly base: THREE.DataArrayTexture;
  readonly ormh: THREE.DataArrayTexture | null;
  readonly normal: THREE.DataArrayTexture | null;
  readonly orientMask: readonly [number, number];
  readonly hasOrient: boolean;
  readonly macroScales: readonly [number, number];
}

export interface BindWorldPomOptions {
  readonly waterTuning?: AshfoxWaterTuningSpec;
  readonly isSoftwareRenderer?: (renderer: THREE.WebGLRenderer) => boolean;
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
  if (!(scratchCanvas instanceof HTMLCanvasElement)) scratchCanvas = document.createElement('canvas');
  if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }
  const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, width, height);
  return ctx;
}

function extractAshfoxTexPixels(
  tex: THREE.Texture,
): {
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

export function buildAshfoxArrayTex(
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
  const arr = new THREE.DataArrayTexture(buf, meta.tilePx, meta.tilePx, meta.layerCount);
  arr.format = THREE.RGBAFormat;
  arr.type = THREE.UnsignedByteType;
  arr.wrapS = THREE.RepeatWrapping;
  arr.wrapT = THREE.RepeatWrapping;
  arr.minFilter = THREE.LinearMipmapLinearFilter;
  arr.magFilter = THREE.LinearFilter;
  arr.generateMipmaps = true;
  arr.anisotropy = 8;
  arr.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  arr.needsUpdate = true;
  cache.set(key, arr);
  if (worldRoot && slotTag) {
    const ud = worldRoot.userData as { __ashfoxArrOwners?: Map<string, THREE.Texture> };
    (ud.__ashfoxArrOwners ??= new Map<string, THREE.Texture>()).set(key, tex);
  }
  return arr;
}

export function resolveAshfoxTerrainArray(
  std: THREE.MeshStandardMaterial,
  worldRoot?: THREE.Object3D | null,
): AshfoxTerrainArrayBundle | null {
  const meta = (std.userData as { ashfoxTerrainArray?: AshfoxTerrainArrayMeta } | undefined)
    ?.ashfoxTerrainArray;
  if (!meta || !std.map) return null;
  const base = buildAshfoxArrayTex(std.map, meta, true, worldRoot, 'terrain_base');
  if (!base) return null;
  const ormh = buildAshfoxArrayTex(std.roughnessMap, meta, false, worldRoot, 'terrain_ormh');
  const normal = buildAshfoxArrayTex(std.normalMap, meta, false, worldRoot, 'terrain_normal');
  const orientMask = buildTerrainOrientMask(meta.orientableLayers ?? [], meta.lipLayers ?? []);
  const ms = meta.macroScaleM;
  return {
    base,
    ormh,
    normal,
    orientMask,
    hasOrient: orientMask[0] !== 0 || orientMask[1] !== 0,
    macroScales: [ms?.[0] ?? 24, ms?.[1] ?? 96],
  };
}

export function injectAshfoxTerrainArrayShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  bundle: AshfoxTerrainArrayBundle,
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
  software = false,
): void {
  if (software) {
    bundle.base.anisotropy = 1;
    if (bundle.ormh) bundle.ormh.anisotropy = 1;
    if (bundle.normal) bundle.normal.anisotropy = 1;
  }
  Object.assign(shader.uniforms, {
    uAshfoxTerrainBaseArr: { value: bundle.base },
    uAshfoxTerrainOrmhArr: { value: bundle.ormh ?? bundle.base },
    uAshfoxTerrainNormArr: { value: bundle.normal ?? bundle.base },
    uAshfoxHasOrmhArr: { value: bundle.ormh ? 1 : 0 },
    uAshfoxHasNormArr: { value: bundle.normal ? 1 : 0 },
    uAshfoxHasOrient: { value: bundle.hasOrient ? 1 : 0 },
    uAshfoxPomEnable: ASHFOX_POM_ENABLE_UNIFORM,
    uAshfoxLayerOrientMask: {
      value: new THREE.Vector2(bundle.orientMask[0], bundle.orientMask[1]),
    },
    uAshfoxPomScale: { value: software ? 0 : waterTuning.pomHeightScale },
    uAshfoxPomFadeStart: { value: waterTuning.pomFadeStartM },
    uAshfoxPomFadeEnd: { value: waterTuning.pomFadeEndM },
    uAshfoxMacroScales: { value: new THREE.Vector2(bundle.macroScales[0], bundle.macroScales[1]) },
  });
  const patched = patchThreeTerrainArrayShaderSource(
    shader.vertexShader,
    shader.fragmentShader,
    waterTuning,
  );
  shader.vertexShader = patched.vertexShader;
  shader.fragmentShader = software
    ? `#define ASHFOX_NO_POM 1\n${patched.fragmentShader}`
    : patched.fragmentShader;
}

export function resolveAshfoxHeightMap(
  std: THREE.MeshStandardMaterial,
  worldRoot?: THREE.Object3D | null,
): THREE.Texture | null {
  const ud = std.userData as
    | { ashfoxHeightMap?: THREE.Texture; heightPng?: THREE.Texture }
    | undefined;
  if (ud?.ashfoxHeightMap instanceof THREE.Texture) return ud.ashfoxHeightMap;
  if (ud?.heightPng instanceof THREE.Texture) return ud.heightPng;
  if (std.displacementMap) return std.displacementMap;
  if (std.bumpMap) return std.bumpMap;
  if (std.name === 'world_horizon') return null;
  const rootTex = (worldRoot?.userData as { terrainHeightMap?: THREE.Texture } | undefined)
    ?.terrainHeightMap;
  return rootTex instanceof THREE.Texture && /terrain/i.test(std.name) ? rootTex : null;
}

export function injectAshfoxPomShader(
  shader: THREE.WebGLProgramParametersWithUniforms,
  heightTex: THREE.Texture,
  waterTuning: AshfoxWaterTuningSpec = SDK_DEFAULT_WATER_TUNING,
  software = false,
): void {
  Object.assign(shader.uniforms, {
    uAshfoxHeightMap: { value: heightTex },
    uAshfoxHasHeightMap: { value: 1 },
    uAshfoxPomEnable: ASHFOX_POM_ENABLE_UNIFORM,
    uAshfoxPomScale: { value: software ? 0 : waterTuning.pomHeightScale },
    uAshfoxPomFadeStart: { value: waterTuning.pomFadeStartM },
    uAshfoxPomFadeEnd: { value: waterTuning.pomFadeEndM },
  });
  const patched = patchThreePomShaderSource(shader.fragmentShader);
  shader.fragmentShader = software ? `#define ASHFOX_NO_POM 1\n${patched}` : patched;
}

function installPomMaterialHook(
  std: THREE.MeshStandardMaterial,
  tag: string,
  inject: (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => void,
): void {
  const ud = std.userData as Record<string, unknown>;
  if (!Object.prototype.hasOwnProperty.call(ud, '__ashfoxPomBaseCompile')) {
    ud.__ashfoxPomBaseCompile = std.onBeforeCompile;
    ud.__ashfoxPomBaseKey = std.customProgramCacheKey;
  }
  const baseCompile = ud.__ashfoxPomBaseCompile as THREE.Material['onBeforeCompile'] | undefined;
  const baseKey = ud.__ashfoxPomBaseKey as THREE.Material['customProgramCacheKey'] | undefined;
  std.customProgramCacheKey = () => `${baseKey ? baseKey.call(std) : ''}|${tag}`;
  std.onBeforeCompile = (shader, r) => {
    if (baseCompile) baseCompile.call(std, shader, r);
    inject(shader, r);
  };
  std.needsUpdate = true;
}

function isPomExcludedNode(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (cur.name === 'world_horizon') return true;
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

function bindWorldMaterialPom(
  mat: THREE.Material,
  worldRoot: THREE.Object3D | null,
  options?: BindWorldPomOptions,
  protectedTexs: ReadonlySet<THREE.Texture> = new Set(),
): void {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.name === 'world_water' || std.name === 'world_horizon') {
    return;
  }
  const waterTuning = options?.waterTuning ?? SDK_DEFAULT_WATER_TUNING;
  const ud = std.userData as Record<string, unknown>;
  const bundle = resolveAshfoxTerrainArray(std, worldRoot);
  if (bundle) {
    disposeDuplicateAtlasTextures(std, worldRoot, protectedTexs);
    if (ud.__ashfoxTerrainArr === bundle.base) return;
    ud.__ashfoxTerrainArr = bundle.base;
    ud.__ashfoxPomBound = true;
    installPomMaterialHook(std, 'terrainArr', (shader, renderer) =>
      injectAshfoxTerrainArrayShader(
        shader,
        bundle,
        waterTuning,
        options?.isSoftwareRenderer?.(renderer) ?? false,
      ),
    );
    return;
  }
  const heightTex = resolveAshfoxHeightMap(std, worldRoot);
  if (!heightTex || ud.__ashfoxPomTex === heightTex) return;
  ud.__ashfoxPomTex = heightTex;
  ud.__ashfoxPomBound = true;
  installPomMaterialHook(std, 'pom', (shader, renderer) =>
    injectAshfoxPomShader(
      shader,
      heightTex,
      waterTuning,
      options?.isSoftwareRenderer?.(renderer) ?? false,
    ),
  );
}

/** Binds terrain `Texture2DArray` + POM shaders directly on `root` (skipping `world_horizon` only). */
export function bindWorldRootPom(
  root: THREE.Object3D,
  worldRoot: THREE.Object3D | null = root,
  options?: BindWorldPomOptions,
): void {
  const primaryMats = new Set<THREE.Material>();
  const protectedTexs = new Set<THREE.Texture>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    const excluded = isPomExcludedNode(obj);
    for (const m of mats) {
      if (!m) continue;
      if (!excluded && m.blending !== THREE.AdditiveBlending) primaryMats.add(m);
      const isArrMat = Boolean((m.userData as { ashfoxTerrainArray?: unknown }).ashfoxTerrainArray);
      if (excluded || !isArrMat) {
        const std = m as THREE.MeshStandardMaterial;
        if (std.map?.isTexture) protectedTexs.add(std.map);
        if (std.roughnessMap?.isTexture) protectedTexs.add(std.roughnessMap);
        if (std.metalnessMap?.isTexture) protectedTexs.add(std.metalnessMap);
        if (std.normalMap?.isTexture) protectedTexs.add(std.normalMap);
      }
    }
  });
  for (const m of primaryMats) bindWorldMaterialPom(m, worldRoot, options, protectedTexs);
}
