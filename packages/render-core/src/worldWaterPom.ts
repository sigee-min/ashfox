import * as THREE from 'three';
import {
  ASHFOX_POM_ENABLE_UNIFORM,
  WORLD_WATER_TUNING,
  buildTerrainOrientMask,
  patchThreePomShaderSource,
  patchThreeTerrainArrayShaderSource,
  sliceAtlasToArrayBuffer,
  type AshfoxTerrainArrayMeta,
} from '@ashfox/engine-core/exports/worldSdk';
import { isSoftwareWebGl } from './webglSoftware';

interface ArrayBundle {
  readonly base: THREE.DataArrayTexture;
  readonly ormh: THREE.DataArrayTexture | null;
  readonly normal: THREE.DataArrayTexture | null;
  readonly orientMask: number[];
  readonly hasOrient: boolean;
  readonly macroScales: readonly [number, number];
}

const globalTerrainArrayCache = new WeakMap<object, Map<string, THREE.DataArrayTexture>>();
let scratchCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;

const getScratch2dContext = (
  width: number,
  height: number,
): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null => {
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
  if (!(scratchCanvas instanceof HTMLCanvasElement)) {
    scratchCanvas = document.createElement('canvas');
  }
  if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }
  const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.clearRect(0, 0, width, height);
  return ctx;
};

const extractTexPixels = (
  tex: THREE.Texture,
): {
  readonly data: Uint8Array | Uint8ClampedArray;
  readonly width: number;
  readonly height: number;
} | null => {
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
};

const buildTerrainArrayTex = (
  tex: THREE.Texture | null | undefined,
  meta: AshfoxTerrainArrayMeta,
  srgb: boolean,
): THREE.DataArrayTexture | null => {
  if (!tex) return null;
  const sourceKey = ((tex as { source?: object }).source ?? tex) as object;
  let cache = globalTerrainArrayCache.get(sourceKey);
  if (!cache) {
    cache = new Map<string, THREE.DataArrayTexture>();
    globalTerrainArrayCache.set(sourceKey, cache);
  }
  const key = `${meta.cols}|${meta.layerCount}|${meta.tilePx}|${srgb ? 1 : 0}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const px = extractTexPixels(tex);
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
  arr.anisotropy = 16;
  arr.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  arr.needsUpdate = true;
  cache.set(key, arr);
  // Free the redundant 2D atlas GPU texture once its slices are packed into the DataArrayTexture.
  tex.dispose();
  return arr;
};

const resolveTerrainArrayBundle = (
  std: THREE.MeshStandardMaterial,
  _worldRoot: THREE.Object3D | null,
): ArrayBundle | null => {
  const meta = (std.userData as { ashfoxTerrainArray?: AshfoxTerrainArrayMeta } | undefined)
    ?.ashfoxTerrainArray;
  if (!meta || !std.map) return null;
  const base = buildTerrainArrayTex(std.map, meta, true);
  if (!base) return null;
  const ormh = buildTerrainArrayTex(std.roughnessMap, meta, false);
  const normal = buildTerrainArrayTex(std.normalMap, meta, false);
  const orientMask = buildTerrainOrientMask(meta.orientableLayers ?? [], meta.lipLayers ?? []);
  const ms = meta.macroScaleM;
  return {
    base,
    ormh,
    normal,
    orientMask,
    hasOrient: orientMask.some((v) => v > 0.5),
    macroScales: [ms?.[0] ?? 24, ms?.[1] ?? 96],
  };
};

const injectTerrainArrayShader = (
  shader: THREE.WebGLProgramParametersWithUniforms,
  bundle: ArrayBundle,
  renderer: THREE.WebGLRenderer,
): void => {
  const software = isSoftwareWebGl(renderer);
  if (software) {
    bundle.base.anisotropy = 1;
    if (bundle.ormh) bundle.ormh.anisotropy = 1;
    if (bundle.normal) bundle.normal.anisotropy = 1;
  }
  shader.uniforms.uAshfoxTerrainBaseArr = { value: bundle.base };
  shader.uniforms.uAshfoxTerrainOrmhArr = { value: bundle.ormh ?? bundle.base };
  shader.uniforms.uAshfoxTerrainNormArr = { value: bundle.normal ?? bundle.base };
  shader.uniforms.uAshfoxHasOrmhArr = { value: bundle.ormh ? 1 : 0 };
  shader.uniforms.uAshfoxHasNormArr = { value: bundle.normal ? 1 : 0 };
  shader.uniforms.uAshfoxHasOrient = { value: bundle.hasOrient ? 1 : 0 };
  shader.uniforms.uAshfoxPomEnable = ASHFOX_POM_ENABLE_UNIFORM;
  shader.uniforms.uAshfoxLayerOrient = { value: bundle.orientMask };
  shader.uniforms.uAshfoxPomScale = { value: software ? 0 : WORLD_WATER_TUNING.pomHeightScale };
  shader.uniforms.uAshfoxPomFadeStart = { value: WORLD_WATER_TUNING.pomFadeStartM };
  shader.uniforms.uAshfoxPomFadeEnd = { value: WORLD_WATER_TUNING.pomFadeEndM };
  shader.uniforms.uAshfoxMacroScales = {
    value: new THREE.Vector2(bundle.macroScales[0], bundle.macroScales[1]),
  };
  const patched = patchThreeTerrainArrayShaderSource(shader.vertexShader, shader.fragmentShader);
  shader.vertexShader = patched.vertexShader;
  shader.fragmentShader = software
    ? `#define ASHFOX_NO_POM 1\n${patched.fragmentShader}`
    : patched.fragmentShader;
};

/** Resolves an optional height map texture for non-array terrain/world materials. */
const resolveWorldHeightMap = (
  std: THREE.MeshStandardMaterial,
  worldRoot: THREE.Object3D | null,
): THREE.Texture | null => {
  const ud = std.userData as
    { ashfoxHeightMap?: THREE.Texture; heightPng?: THREE.Texture } | undefined;
  if (ud?.ashfoxHeightMap instanceof THREE.Texture) return ud.ashfoxHeightMap;
  if (ud?.heightPng instanceof THREE.Texture) return ud.heightPng;
  if (std.displacementMap) return std.displacementMap;
  if (std.bumpMap) return std.bumpMap;
  if (std.name === 'world_horizon') return null;
  const rootTex = (worldRoot?.userData as { terrainHeightMap?: THREE.Texture } | undefined)
    ?.terrainHeightMap;
  return rootTex instanceof THREE.Texture && /terrain/i.test(std.name) ? rootTex : null;
};

/** Injects distance-faded POM (`16-25m`) uniforms and GLSL when a height map is present. */
const injectWorldPomShader = (
  shader: THREE.WebGLProgramParametersWithUniforms,
  heightTex: THREE.Texture | null,
  renderer: THREE.WebGLRenderer,
): void => {
  if (!heightTex) return;
  const software = isSoftwareWebGl(renderer);
  shader.uniforms.uAshfoxHeightMap = { value: heightTex };
  shader.uniforms.uAshfoxHasHeightMap = { value: 1 };
  shader.uniforms.uAshfoxPomEnable = ASHFOX_POM_ENABLE_UNIFORM;
  shader.uniforms.uAshfoxPomScale = {
    value: software ? 0 : WORLD_WATER_TUNING.pomHeightScale,
  };
  shader.uniforms.uAshfoxPomFadeStart = { value: WORLD_WATER_TUNING.pomFadeStartM };
  shader.uniforms.uAshfoxPomFadeEnd = { value: WORLD_WATER_TUNING.pomFadeEndM };
  const patched = patchThreePomShaderSource(shader.fragmentShader);
  shader.fragmentShader = software ? `#define ASHFOX_NO_POM 1\n${patched}` : patched;
};

const installMaterialHook = (
  std: THREE.MeshStandardMaterial,
  tag: string,
  inject: (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => void,
): void => {
  const prevCompile = std.onBeforeCompile;
  const prevKey = std.customProgramCacheKey;
  std.customProgramCacheKey = () => `${prevKey ? prevKey.call(std) : ''}|${tag}`;
  std.onBeforeCompile = (shader, r) => {
    if (prevCompile) prevCompile.call(std, shader, r);
    inject(shader, r);
  };
  std.needsUpdate = true;
};

/**
 * Upgrades terrain `ashfoxTerrainArray` materials to hardware `DataArrayTexture` + `ORMH` POM +
 * continuous macro modulation, falling back to `ashfoxHeightMap` POM on legacy heightmap mats.
 */
const isLodOrHorizonOnlyNode = (obj: THREE.Object3D): boolean => {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if (cur.name === 'world_horizon' || /_LOD[12](?:_|$)/i.test(cur.name || '')) return true;
  }
  return false;
};

const bindWorldMaterialPom = (mat: THREE.Material, worldRoot: THREE.Object3D | null): void => {
  const std = mat as THREE.MeshStandardMaterial;
  if (!std.isMeshStandardMaterial || std.name === 'world_water' || std.name === 'world_horizon') {
    return;
  }
  const ud = std.userData as Record<string, unknown>;
  const bundle = resolveTerrainArrayBundle(std, worldRoot);
  if (bundle) {
    if (ud.__ashfoxTerrainArr === bundle.base) return;
    ud.__ashfoxTerrainArr = bundle.base;
    installMaterialHook(std, 'terrainArr', (shader, renderer) =>
      injectTerrainArrayShader(shader, bundle, renderer),
    );
    return;
  }
  const heightTex = resolveWorldHeightMap(std, worldRoot);
  if (!heightTex || ud.__ashfoxPomTex === heightTex) return;
  ud.__ashfoxPomTex = heightTex;
  installMaterialHook(std, 'pom', (shader, renderer) =>
    injectWorldPomShader(shader, heightTex, renderer),
  );
};

const collectPrimaryMaterials = (root: THREE.Object3D): Set<THREE.Material> => {
  const primaryMats = new Set<THREE.Material>();
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || isLodOrHorizonOnlyNode(obj)) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (m && m.blending !== THREE.AdditiveBlending) primaryMats.add(m);
    }
  });
  return primaryMats;
};

/** Traverses `root` and binds terrain `Texture2DArray` + POM shaders (skipping horizon & LOD1/2-only mats). */
export const bindWorldRootPom = (
  root: THREE.Object3D,
  worldRoot: THREE.Object3D | null = root,
): void => {
  for (const m of collectPrimaryMaterials(root)) bindWorldMaterialPom(m, worldRoot);
};
