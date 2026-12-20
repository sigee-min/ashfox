import {
  atlasSurface,
  bindAtlasLayers,
  bindWorldAtlas,
  terrainPhysicalMaterial,
  hasAtlasBounds,
  installPomMaterialHook,
  pomUniforms,
  unbindAtlasPom,
  worldWetRoughnessFloorRef,
} from './atlasPom';
import { bindPomTier, refreshPomTier, type BindWorldPomOptions } from './worldPomTier';
import * as THREE from 'three';
import { LOOK_QUALITY_TIERS, type LookQualitySpec } from '../../spec/look';
import { TERRAIN_ATLAS_VERSION, validPomDepth } from '../../spec/surface';
import { MAX_ASHFOX_SURFACE_LAYERS, threeAdapter } from './adapter';
import { hasSharedTextureSource, isSharedTexture } from './assets';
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

const globalTerrainArrayCache = new WeakMap<object, Map<string, THREE.DataArrayTexture>>();
let scratchCanvas: OffscreenCanvas | HTMLCanvasElement | null = null;

function getScratch2dContext(
  width: number,
  height: number,
): OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null {
  if (typeof OffscreenCanvas !== 'undefined') {
    if (!(scratchCanvas instanceof OffscreenCanvas))
      scratchCanvas = new OffscreenCanvas(width, height);
  } else if (typeof document !== 'undefined') {
    if (!(scratchCanvas instanceof HTMLCanvasElement))
      scratchCanvas = document.createElement('canvas');
  } else {
    return null;
  }
  if (scratchCanvas.width !== width || scratchCanvas.height !== height) {
    scratchCanvas.width = width;
    scratchCanvas.height = height;
  }
  const ctx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  if (ctx) {
    ctx.clearRect(0, 0, width, height);
    return ctx;
  }
  if (typeof document === 'undefined' || scratchCanvas instanceof HTMLCanvasElement) return null;
  scratchCanvas = document.createElement('canvas');
  scratchCanvas.width = width;
  scratchCanvas.height = height;
  const domCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });
  domCtx?.clearRect(0, 0, width, height);
  return domCtx;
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

let readbackGl: WebGL2RenderingContext | null | undefined;

function getReadbackGl(): WebGL2RenderingContext | null {
  if (readbackGl !== undefined) return readbackGl;
  if (typeof WebGL2RenderingContext === 'undefined') {
    readbackGl = null;
    return null;
  }
  const canvas =
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(1, 1)
      : typeof document !== 'undefined'
        ? document.createElement('canvas')
        : null;
  readbackGl = canvas
    ? canvas.getContext('webgl2', { premultipliedAlpha: false, preserveDrawingBuffer: false })
    : null;
  return readbackGl;
}

/** Lossless RGBA8 readback via WebGL2 (avoids 2D canvas alpha premultiplication destroying low-alpha normal RGB). */
function readImagePixelsLossless(
  gl: WebGL2RenderingContext,
  img: TexImageSource,
  width: number,
  height: number,
): Uint8Array {
  const tex = gl.createTexture();
  const fbo = gl.createFramebuffer();
  if (!tex || !fbo) {
    if (tex) gl.deleteTexture(tex);
    if (fbo) gl.deleteFramebuffer(fbo);
    throw new Error('Failed to allocate lossless atlas readback target');
  }
  const out = new Uint8Array(width * height * 4);
  const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
  const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null;
  try {
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  } finally {
    gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
    gl.bindTexture(gl.TEXTURE_2D, prevTex);
    gl.deleteFramebuffer(fbo);
    gl.deleteTexture(tex);
  }
}

export function isTexImageSource(img: unknown): img is TexImageSource {
  return !(typeof SVGImageElement !== 'undefined' && img instanceof SVGImageElement);
}

function extractAshfoxTexPixels({ img, width, height }: ReturnType<typeof terrainImage>) {
  const data = img.data;
  if (data) return { data, width, height };
  const gl = getReadbackGl();
  if (gl && isTexImageSource(img)) {
    return { data: readImagePixelsLossless(gl, img, width, height), width, height };
  }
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
    wetRoughnessFloor?: { value: number };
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
  shader.vertexShader = patched.vertexShader;
  shader.fragmentShader = settings.hasAerialWetness
    ? '#define ASHFOX_HAS_AERIAL_WETNESS\n' + patched.fragmentShader
    : patched.fragmentShader;
}

function isPomExcludedNode(obj: THREE.Object3D): boolean {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    if ((cur.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'horizon')
      return true;
  }
  return false;
}

function retainMapWithUvTransform(
  src: THREE.Texture,
  ownerBase: THREE.Texture | null,
): THREE.Texture | null {
  if (!ownerBase) return null;
  if (
    src.offset.equals(ownerBase.offset) &&
    src.repeat.equals(ownerBase.repeat) &&
    src.center.equals(ownerBase.center) &&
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
  protectedResources: ReadonlySet<unknown>,
): void {
  const owners = (worldRoot?.userData as { __ashfoxArrOwners?: Map<string, THREE.Texture> })
    ?.__ashfoxArrOwners;
  if (!owners?.size) return;
  const ownerSet = new Set(owners.values());
  let ownerBase: THREE.Texture | null = null;
  for (const [key, val] of owners) {
    if (key.startsWith('terrain_base|')) {
      ownerBase = val;
      break;
    }
  }
  for (const slot of TERRAIN_ATLAS_SLOTS) {
    const tex = std[slot];
    if (!tex || !tex.isTexture || ownerSet.has(tex) || protectedResources.has(tex)) continue;
    if (slot === 'map') {
      const nextMap = retainMapWithUvTransform(tex, ownerBase);
      if (nextMap) std.map = nextMap;
    } else {
      std[slot] = null;
    }
    const img = tex.image as { close?: () => void } | undefined;
    if ((!ownerBase || tex.source !== ownerBase.source) && !isSharedTexture(tex)) {
      if (!protectedResources.has(img) && !hasSharedTextureSource(tex)) img?.close?.();
      tex.dispose();
    }
    if (slot === 'map' && !ownerBase) std.map = null;
  }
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
        )
      : null,
    normal: normalSrc
      ? buildAshfoxArrayTex(terrainImage(normalSrc, meta), meta, false, worldRoot, 'terrain_normal')
      : null,
    uvScale: meta.uvScale ?? std.map.repeat.x,
    emissiveLayers: meta.emissiveLayers ?? [],
    surfaceLayers: resolveSurfaceLayerTable(
      meta.layers,
      meta.hasBasinPotential === true || meta.atlasVersion === TERRAIN_ATLAS_VERSION,
      worldRoot,
    ),
  };
  const physical = terrainPhysicalMaterial(std);
  if (meta.scatter)
    physical.defines = {
      ...physical.defines,
      ASHFOX_SCATTER_COLS: meta.cols,
      ASHFOX_SCATTER_ROWS: meta.rows,
    };
  disposeDuplicateAtlasTextures(physical, worldRoot, protectedResources);
  const ud = physical.userData as Record<string, unknown>;
  const program = bindPomTier(worldRoot, physical, Boolean(bundle.ormh), options);
  ud.__ashfoxTerrainArr = bundle.base;
  ud.__ashfoxPomBound = true;
  installPomMaterialHook(physical, program.tag, (shader) =>
    patchTerrainProgram(shader, bundle, {
      ...program,
      wetRoughnessFloor: worldWetRoughnessFloorRef(worldRoot),
      hasAerialWetness: Boolean(
        (physical.userData as { __ashfoxAerialBound?: boolean }).__ashfoxAerialBound,
      ),
    }),
  );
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
