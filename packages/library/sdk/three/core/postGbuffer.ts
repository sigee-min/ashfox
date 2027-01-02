import { WATER_BODY_CAPACITY } from './worldWater';
import * as THREE from 'three';
import { packSurfaceResponse } from './worldSurface';
import type { SurfaceResponse } from '../../spec/surface';
import { POST_MATERIAL_DEFAULTS } from '../../spec/post';
import { WETNESS_TUNING } from '../../spec/wetness';
import { threeAdapter, withRenderState } from './adapter';
import { bindProxyEmission } from './regionalEmission';
import { bindScreenSurface } from './atlasPom';
import { surfaceWeather } from './worldAtmoMaterials';
import { regionalNormal } from './regionalNormal';
import { regionalPoses } from './post/motion';
import { isFoliage, readFloraSwayConfig } from './worldFlora';
import { getArraySurface, type ArraySurface } from './arraySurface';
import type { AshfoxEntityWetExposureRef } from './worldWetExposure';
import { isWorldWaterMesh } from './worldWaterMount';

export interface PostUniformValue {
  value:
    | number
    | THREE.Vector2
    | THREE.Vector3
    | THREE.Vector4
    | THREE.Matrix4
    | THREE.Color
    | THREE.Texture
    | Float32Array;
}

interface TerrainLayerWetEntry extends Partial<SurfaceResponse> {
  readonly patternScale?: number;
  readonly wet?: boolean;
  readonly triplanar?: boolean;
  readonly porosity?: number;
}

interface TerrainArrayMeta {
  readonly layers?: readonly TerrainLayerWetEntry[];
}

interface MaterialUserData {
  ashfoxReflectMask?: number;
  ashfoxTerrainArray?: TerrainArrayMeta;
  pomDepthM?: number;
  ashfoxEmissive?: { intensity?: number; color?: readonly [number, number, number] };
}

const DEFAULT_WET_TUNING = new THREE.Vector4(
  WETNESS_TUNING.porosityDarkening,
  WETNESS_TUNING.roughnessDrop,
  WETNESS_TUNING.wetRoughnessFloor,
  WETNESS_TUNING.normalFlatten,
);

const DEFAULT_WET_RIPPLE = new THREE.Vector4(
  WETNESS_TUNING.rippleFrequency,
  WETNESS_TUNING.rippleSpeed,
  WETNESS_TUNING.verticalSheenGain,
  WETNESS_TUNING.skyExposureDryCutoff,
);

/** Geometry supplied by the source material has to deform the depth and
 * velocity proxy as well. The binding lives as long as that material. */
const geometryPrograms = new WeakMap<THREE.Material, (proxy: THREE.ShaderMaterial) => void>();

export const bindGbufferProgram = (
  source: THREE.Material,
  apply: (proxy: THREE.ShaderMaterial) => void,
): void => {
  geometryPrograms.set(source, apply);
};

interface ResolvedTerrainSources {
  readonly surface: ArraySurface | undefined;
  readonly ormhTex: THREE.Texture | null;
  readonly basinNorm: THREE.Texture | null;
  readonly emissiveTex: THREE.Texture | null;
}

const resolveTerrainSources = (
  std: THREE.MeshStandardMaterial | undefined,
  isWater: boolean,
): ResolvedTerrainSources => {
  const surface = !isWater && std ? getArraySurface(std) : undefined;
  if (surface) {
    return { surface, ormhTex: surface.mr, basinNorm: surface.normal, emissiveTex: null };
  }
  return {
    surface,
    ormhTex: (!isWater && std?.roughnessMap) || null,
    basinNorm: std?.normalMap ?? null,
    emissiveTex: (!isWater && std?.emissiveMap) || null,
  };
};

const buildLayerWetTex = (layers: readonly TerrainLayerWetEntry[]): THREE.DataTexture => {
  const data = new Float32Array(256 * 12);
  data.set(packSurfaceResponse(layers, Math.min(256, layers.length)), 256 * 4);
  for (let i = 0; i < Math.min(256, layers.length); i += 1) {
    const entry = layers[i]!;
    const wetBit = entry.wet !== false ? 1 : 0;
    const triplanarBit = entry.triplanar === true ? 4 : 0;
    data[i * 4] = (wetBit | triplanarBit) / 255;
    data[i * 4 + 1] = entry.porosity ?? 0;
    data[i * 4 + 2] = entry.patternScale ?? 1;
  }
  const tex = new THREE.DataTexture(data, 256, 3, THREE.RGBAFormat, THREE.FloatType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
};

interface ProxyVariants {
  readonly byKey: Map<string, THREE.ShaderMaterial>;
  readonly dispose: () => void;
  layerWet?: THREE.DataTexture;
}

const isMaterialEligible = (
  mat: THREE.Material | null | undefined,
  isWaterSurface: boolean,
): mat is THREE.Material =>
  Boolean(
    mat &&
    mat.visible &&
    (isWaterSurface || mat.depthWrite !== false) &&
    !(
      mat instanceof THREE.SpriteMaterial ||
      mat instanceof THREE.PointsMaterial ||
      mat instanceof THREE.LineBasicMaterial
    ),
  );

interface GbufferPassParams {
  readonly surfaceWetness: number;
  readonly puddleCoverage: number;
  readonly rainIntensity: number;
  readonly rippleTime: number;
  readonly windTime: number;
  readonly waveTime: number;
  readonly prevWindTime: number;
  readonly prevWaveTime: number;
  readonly resetMotion: boolean;
}

const isWaterMaterial = (src: THREE.Material, isWaterSurface: boolean): boolean => {
  const phys = src instanceof THREE.MeshPhysicalMaterial ? src : undefined;
  return (
    isWaterSurface ||
    Boolean((src.userData as { ashfoxWater?: unknown }).ashfoxWater) ||
    (phys ? phys.transmission > 0.1 : false)
  );
};

const readUniform = (mat: THREE.Material, key: string): unknown =>
  (mat as { uniforms?: Record<string, { value?: unknown }> }).uniforms?.[key]?.value;

const readUniformFloat = (mat: THREE.Material, key: string, fallback: number): number => {
  const v = readUniform(mat, key);
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
};

const readUniformVec4 = (
  mat: THREE.Material,
  key: string,
  out: THREE.Vector4,
  fallback: THREE.Vector4,
): void => {
  const v = readUniform(mat, key);
  if (v instanceof THREE.Vector4) {
    out.copy(v);
    return;
  }
  out.copy(fallback);
};

const setTexUniform = (
  u: Record<string, PostUniformValue>,
  hasKey: string,
  texKey: string,
  tex: THREE.Texture | null | undefined,
  fallback: THREE.DataTexture,
): void => {
  u[hasKey]!.value = tex ? 1 : 0;
  u[texKey]!.value = tex ?? fallback;
};

/** Wet exposure mode: 0 = open sky (1.0), 1 = _sky_edge.y, 2 = aAshfoxWetExposure, 3 = entity uniform. */
const resolveWetExposureMode = (obj: THREE.Object3D, geometry: THREE.BufferGeometry): number => {
  if (geometry.getAttribute('_sky_edge')) return 1;
  if (geometry.getAttribute('aAshfoxWetExposure')) return 2;
  const ud = obj.userData as { __ashfoxEntityWetExposureRef?: AshfoxEntityWetExposureRef };
  return ud.__ashfoxEntityWetExposureRef ? 3 : 0;
};

const waterProxyUniforms = (
  source: THREE.Material,
  defines: Record<string, number>,
): Record<string, THREE.IUniform> => {
  if (!(source instanceof THREE.ShaderMaterial) || !source.uniforms.uBodyMotion) return {};
  defines.ASHFOX_WATER_BODIES = WATER_BODY_CAPACITY;
  const { uBodyMotion, uBodyWaves, uBodyFoamColor } = source.uniforms;
  return { uBodyMotion, uBodyWaves: uBodyWaves!, uBodyFoamColor: uBodyFoamColor! };
};

const buildProxyDefines = (
  isWater: boolean,
  wetMode: number,
  atlasLayer: boolean,
  surface: ArraySurface | undefined,
): Record<string, number> => {
  const defines: Record<string, number> = {};
  if (isWater) return defines;
  if (wetMode === 1) defines.ASHFOX_GBUF_SKY_EDGE = 1;
  if (wetMode === 2) defines.ASHFOX_GBUF_WET_EXP = 1;
  if (atlasLayer) defines.ASHFOX_GBUF_ATLAS_LAYER = 1;
  if (surface) defines.ASHFOX_GBUF_SURFACE = surface.layers.length;
  return defines;
};

const syncProxyWetness = (
  u: Record<string, PostUniformValue>,
  src: THREE.Material,
  ud: MaterialUserData,
  std: THREE.MeshStandardMaterial | undefined,
  isWater: boolean,
  wetMode: number,
  params: GbufferPassParams,
  sources: ResolvedTerrainSources,
  variants: ProxyVariants,
  fallbackTex: THREE.DataTexture,
): void => {
  const { ormhTex, surface } = sources;
  const { surfaceWetness, puddleCoverage, rainIntensity } = params;
  const layers = surface ? surface.layers : ud.ashfoxTerrainArray?.layers;
  const layerWet =
    !isWater && layers?.length ? (variants.layerWet ??= buildLayerWetTex(layers)) : undefined;
  const hasPackedAtlas = Boolean(ud.ashfoxTerrainArray || getArraySurface(src));
  const rough = std ? std.roughness : readUniformFloat(src, 'roughness', 0.85);
  // glTF packed terrain sets metallicFactor=1 as a multiplier for orm.b (0 on dielectrics).
  const metal =
    hasPackedAtlas && !ormhTex ? 0 : std ? std.metalness : readUniformFloat(src, 'metalness', 0);
  u.uRoughness!.value = rough;
  u.uMetalness!.value = Math.max(0, Math.min(1, metal));
  u.uWetExposureMode!.value = wetMode;
  if (!surfaceWeather.has(src)) {
    u.uAshfoxPuddleCoverage!.value = isWater
      ? 0
      : readUniformFloat(src, 'uAshfoxPuddleCoverage', puddleCoverage);
    u.uAshfoxSurfaceWetness!.value = isWater
      ? 0
      : readUniformFloat(src, 'uAshfoxSurfaceWetness', surfaceWetness);
    u.uAshfoxRainIntensity!.value = isWater
      ? 0
      : readUniformFloat(src, 'uAshfoxRainIntensity', rainIntensity);
    readUniformVec4(
      src,
      'uAshfoxWetTuning',
      u.uAshfoxWetTuning!.value as THREE.Vector4,
      DEFAULT_WET_TUNING,
    );
    readUniformVec4(
      src,
      'uAshfoxWetRipple',
      u.uAshfoxWetRipple!.value as THREE.Vector4,
      DEFAULT_WET_RIPPLE,
    );
  }
  u.uHasPackedOrmh!.value = ormhTex && (hasPackedAtlas || std?.metalnessMap === ormhTex) ? 1 : 0;
  u.uHasLayerWetTex!.value = layerWet ? 1 : 0;
  u.uLayerWetTex!.value = layerWet ?? fallbackTex;
  setTexUniform(u, 'uHasRoughnessMap', 'uRoughnessMap', ormhTex, fallbackTex);
};

const syncProxyNormals = (
  u: Record<string, PostUniformValue>,
  src: THREE.Material,
  isWater: boolean,
  basinNorm: THREE.Texture | null,
  params: GbufferPassParams,
  fallbackTex: THREE.DataTexture,
): void => {
  const { waveTime, prevWaveTime, rippleTime, resetMotion } = params;
  const waveAmplitude = Math.max(0, readUniformFloat(src, 'uWaveAmplitude', 0));
  const ripple = Math.max(0, readUniformFloat(src, 'uRippleSlope', 0));
  const rippleGain = isWater ? Math.min(0.45, ripple * (0.42 / 0.065)) : 0;
  (u.uRippleParams!.value as THREE.Vector3).set(rippleGain, 0, 0);
  const matWaveTime = readUniformFloat(src, 'uTime', waveTime);
  u.uWaveAmplitude!.value = waveAmplitude;
  u.uWaveTime!.value = matWaveTime;
  u.uWavePrevTime!.value = resetMotion ? matWaveTime : prevWaveTime;
  if (!surfaceWeather.has(src))
    u.uAshfoxRippleTime!.value = isWater
      ? matWaveTime * Math.max(0, readUniformFloat(src, 'uMotionSpeed', 1))
      : readUniformFloat(src, 'uAshfoxRippleTime', rippleTime);
  setTexUniform(u, 'uHasNormalMap', 'uNormalMap', basinNorm, fallbackTex);
};

const syncProxyEmissive = (
  u: Record<string, PostUniformValue>,
  ud: MaterialUserData,
  std: THREE.MeshStandardMaterial | undefined,
): void => {
  const col = u.uEmissiveColor!.value as THREE.Color;
  const e = ud.ashfoxEmissive;
  if (e?.color && typeof e.intensity === 'number') {
    col.setRGB(e.color[0], e.color[1], e.color[2]);
    u.uEmissiveIntensity!.value = Math.max(0, e.intensity);
  } else if (std) {
    col.copy(std.emissive);
    u.uEmissiveIntensity!.value = Math.max(0, std.emissiveIntensity);
  } else {
    col.setRGB(0, 0, 0);
    u.uEmissiveIntensity!.value = 0;
  }
};

/** Shared G-buffer proxy cache and MRT render pass for AshfoxPostGraph. */
export class PostGbufferPass {
  private readonly proxies = new Map<THREE.Material, ProxyVariants>();
  private readonly prevModelMatrices = new WeakMap<THREE.Object3D, THREE.Matrix4>();
  private readonly swappedMeshes: THREE.Mesh[] = [];
  private readonly savedMats: (THREE.Material | THREE.Material[])[] = [];
  private readonly suppressedDrawables: (THREE.Sprite | THREE.Mesh | THREE.Points | THREE.Line)[] =
    [];
  private readonly suppressedDrawableMats: (THREE.Material | THREE.Material[])[] = [];
  private readonly proxyArrayPool: THREE.Material[][] = [];
  private readonly excludedMaterial = new THREE.SpriteMaterial({ visible: false });
  private readonly clearColorTmp = new THREE.Color();
  private proxyArrayUsed = 0;
  private frameResetMotion = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    vertShader: string,
    fragShader: string,
    private readonly fallbackTex: THREE.DataTexture,
    private readonly currUnjitteredViewProj: THREE.Matrix4,
    private readonly prevUnjitteredViewProj: THREE.Matrix4,
  ) {
    const aerial = threeAdapter().shaders.aerial;
    this.vertShader = regionalNormal + vertShader;
    this.fragShader = `${aerial.surfaceFilm}\n${aerial.weatherPars}\n${fragShader.replace('// @ashfox:weather', aerial.weather)}`;
  }
  private readonly vertShader: string;
  private readonly fragShader: string;

  private variantsFor(source: THREE.Material): ProxyVariants {
    const cached = this.proxies.get(source);
    if (cached) return cached;
    const variants: ProxyVariants = {
      byKey: new Map(),
      dispose: () => {
        source.removeEventListener('dispose', variants.dispose);
        this.proxies.delete(source);
        variants.layerWet?.dispose();
        for (const mat of variants.byKey.values()) mat.dispose();
      },
    };
    this.proxies.set(source, variants);
    source.addEventListener('dispose', variants.dispose);
    return variants;
  }

  dispose(): void {
    for (const variants of this.proxies.values()) variants.dispose();
    this.excludedMaterial.dispose();
  }

  private getOrCreateProxy(
    variants: ProxyVariants,
    source: THREE.Material,
    isWater: boolean,
    wetMode: number,
    atlasLayer: boolean,
    sources: ResolvedTerrainSources,
    joints: boolean,
  ): THREE.ShaderMaterial {
    const key = (isWater ? 'w' : `${wetMode}|${Number(atlasLayer)}`) + Number(joints);
    const existing = variants.byKey.get(key);
    if (existing) return existing;
    const defines = buildProxyDefines(isWater, wetMode, atlasLayer, sources.surface);
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: this.vertShader,
      fragmentShader: this.fragShader,
      defines,
      side: source.side,
      depthTest: true,
      depthWrite: true,
      blending: THREE.NoBlending,
      toneMapped: false,
      uniforms: {
        ...(isWater ? waterProxyUniforms(source, defines) : {}),
        ...(sources.surface
          ? {
              uSurfaceBase: { value: sources.surface.base },
              uSurfaceEmission: { value: sources.surface.emission },
              uSurfaceGlowFrom: { value: sources.surface.glowFrom },
            }
          : {}),
        uRoughness: { value: POST_MATERIAL_DEFAULTS.roughness },
        uMetalness: { value: 0 },
        uReflectMask: { value: POST_MATERIAL_DEFAULTS.reflectMask },
        ...(surfaceWeather.get(source) ?? {
          uAshfoxPuddleCoverage: { value: POST_MATERIAL_DEFAULTS.puddleCoverage },
          uAshfoxSurfaceWetness: { value: 0 },
          uAshfoxRainIntensity: { value: 0 },
          uAshfoxRippleTime: { value: 0 },
          uAshfoxWetRipple: { value: DEFAULT_WET_RIPPLE.clone() },
          uAshfoxWetTuning: { value: DEFAULT_WET_TUNING.clone() },
          uAshfoxShoreMap: { value: this.fallbackTex },
          uAshfoxShoreGrid: { value: new THREE.Vector4(0, 0, 0, 0) },
          uAshfoxSnowIntensity: { value: 0 },
          uAshfoxSnowMaterial: { value: new THREE.Vector4() },
        }),
        uWetExposureMode: { value: wetMode },
        uEntityWetExposure: { value: 1 },
        uHasPackedOrmh: { value: 0 },
        uHasLayerWetTex: { value: 0 },
        uLayerWetTex: { value: this.fallbackTex },
        uAtlasUvScale: { value: sources.surface?.uvScale ?? 1 },
        uAlphaTest: { value: 0 },
        uFoliage: { value: 0 },
        uHasMap: { value: 0 },
        uMap: { value: this.fallbackTex },
        uHasRoughnessMap: { value: 0 },
        uRoughnessMap: { value: sources.surface?.mr ?? this.fallbackTex },
        uHasNormalMap: { value: 0 },
        uNormalMap: { value: sources.surface?.normal ?? this.fallbackTex },
        uRippleParams: { value: new THREE.Vector3(0, 0, 0) },
        uHasEmissiveMap: { value: 0 },
        uEmissiveMap: { value: this.fallbackTex },
        uEmissiveColor: { value: new THREE.Color(0, 0, 0) },
        uEmissiveIntensity: { value: 0 },
        uReceiverColor: { value: new THREE.Color() },
        uIsTransparent: { value: 0 },
        uStaticAo: { value: POST_MATERIAL_DEFAULTS.ao },
        uPomDepthM: { value: 0 },
        uPrevModelMatrix: { value: new THREE.Matrix4() },
        uCurrUnjitteredViewProj: { value: this.currUnjitteredViewProj },
        uPrevViewProj: { value: this.prevUnjitteredViewProj },
        uWindTime: { value: 0 },
        uWindPrevTime: { value: 0 },
        uWindAmp: { value: 0 },
        uWaveAmplitude: { value: 0 },
        uWaveTime: { value: 0 },
        uWavePrevTime: { value: 0 },
        uIsWater: { value: isWater ? 1 : 0 },
      },
    });
    bindProxyEmission(source, mat);
    if (joints) {
      mat.defines.ASHFOX_JOINTS = 1;
      mat.uniforms.uPrevJoints = { value: null };
      mat.uniforms.uUsePrevJoints = { value: false };
    }
    mat.onBeforeRender = (_renderer, _scene, _camera, _geometry, object) => {
      if (joints) {
        const poses = regionalPoses.get(object)!;
        poses.drawn = true;
        mat.uniforms.uPrevJoints!.value = poses.previous ?? null;
        mat.uniforms.uUsePrevJoints!.value = poses.valid && !this.frameResetMotion;
      }
      const prevMat = this.prevModelMatrices.get(object);
      const uPrev = mat.uniforms.uPrevModelMatrix!.value as THREE.Matrix4;
      uPrev.copy(prevMat && !this.frameResetMotion ? prevMat : object.matrixWorld);
      const ref = (object.userData as { __ashfoxEntityWetExposureRef?: AshfoxEntityWetExposureRef })
        .__ashfoxEntityWetExposureRef;
      if (ref) mat.uniforms.uEntityWetExposure!.value = ref.value;
      mat.uniformsNeedUpdate = true;
    };
    bindScreenSurface(source, mat);
    geometryPrograms.get(source)?.(mat);
    variants.byKey.set(key, mat);
    return mat;
  }

  private suppressObject(obj: THREE.Sprite | THREE.Mesh | THREE.Points | THREE.Line): void {
    this.suppressedDrawables.push(obj);
    this.suppressedDrawableMats.push(obj.material);
    obj.material = this.excludedMaterial;
  }

  private swapMaterial(
    obj: THREE.Mesh,
    saved: THREE.Material | THREE.Material[],
    next: THREE.Material | THREE.Material[],
  ): void {
    this.swappedMeshes.push(obj);
    this.savedMats.push(saved);
    obj.material = next;
  }

  private acquireProxyArray(length: number): THREE.Material[] {
    let arr = this.proxyArrayPool[this.proxyArrayUsed];
    if (!arr) {
      arr = [];
      this.proxyArrayPool.push(arr);
    }
    arr.length = length;
    arr.fill(this.excludedMaterial);
    return arr;
  }

  prepareVariants(mesh: THREE.Mesh, materials: THREE.Material[]) {
    const water = isWorldWaterMesh(mesh);
    for (const source of [mesh.material].flat()) {
      if (!source.visible) continue;
      const variant = this.bindProxy(mesh, source, water);
      if (variant) materials.push(variant);
    }
  }

  private bindProxy(
    obj: THREE.Mesh,
    src: THREE.Material,
    isWaterSurface: boolean,
    params?: GbufferPassParams,
  ): THREE.ShaderMaterial | null {
    if (!isMaterialEligible(src, isWaterSurface)) return null;
    const { geometry } = obj;
    const isWater = isWaterMaterial(src, isWaterSurface);
    const wetMode = isWater ? 0 : resolveWetExposureMode(obj, geometry);
    const std = src instanceof THREE.MeshStandardMaterial ? src : undefined;
    const ud = src.userData as MaterialUserData;
    const sources = resolveTerrainSources(std, isWater);
    const atlasLayer =
      !sources.surface && !!ud.ashfoxTerrainArray && geometry.hasAttribute('ashfoxAtlasLayer');
    const variants = this.variantsFor(src);
    const proxy = this.getOrCreateProxy(
      variants,
      src,
      isWater,
      wetMode,
      atlasLayer,
      sources,
      regionalPoses.has(obj),
    );
    if (!params) return proxy;
    const { windTime, prevWindTime, resetMotion } = params;
    const u = proxy.uniforms as Record<string, PostUniformValue>;
    const isTransparent = isWater || Boolean(src.transparent && (std ? std.opacity < 0.99 : true));
    const reflectMask =
      typeof ud.ashfoxReflectMask === 'number' ? ud.ashfoxReflectMask : isWater ? 1 : 0;
    syncProxyWetness(
      u,
      src,
      ud,
      std,
      isWater,
      wetMode,
      params,
      sources,
      variants,
      this.fallbackTex,
    );
    // Water is not a puddle and carries uStaticAo = 0 as an exact RGBA8 sentinel so composite SSR
    // skips pixels already shaded by worldWater (avoiding double-composited sky/horizon seams).
    u.uReflectMask!.value = Math.max(0, Math.min(1, reflectMask));
    u.uIsTransparent!.value = isTransparent ? 1 : 0;
    u.uAlphaTest!.value = src.alphaTest;
    u.uStaticAo!.value = isWater ? 0 : Math.max(1 / 255, std && std.aoMap ? std.aoMapIntensity : 1);
    u.uPomDepthM!.value =
      typeof ud.pomDepthM === 'number' && Number.isFinite(ud.pomDepthM)
        ? Math.max(0, Math.min(0.05, ud.pomDepthM))
        : 0;
    u.uIsWater!.value = isWater ? 1 : 0;
    const wind = readFloraSwayConfig(src);
    u.uWindAmp!.value = wind.swayAmplitude;
    u.uWindTime!.value = windTime * wind.swayFrequency;
    u.uWindPrevTime!.value = (resetMotion ? windTime : prevWindTime) * wind.swayFrequency;
    setTexUniform(u, 'uHasMap', 'uMap', std?.map, this.fallbackTex);
    syncProxyNormals(u, src, isWater, sources.basinNorm, params, this.fallbackTex);
    setTexUniform(u, 'uHasEmissiveMap', 'uEmissiveMap', sources.emissiveTex, this.fallbackTex);
    const receiver = u.uReceiverColor!.value as THREE.Color;
    if (std) receiver.copy(std.color);
    else receiver.set(0);
    syncProxyEmissive(u, ud, std);
    u.uFoliage!.value = isFoliage(obj, src) ? 1 : 0;
    return proxy;
  }

  private prepareMaterialArray(
    obj: THREE.Mesh,
    srcMat: THREE.Material[],
    isWaterSurface: boolean,
    params: GbufferPassParams,
  ): void {
    const groups = obj.geometry.groups;
    const proxyMats = this.acquireProxyArray(srcMat.length);
    let hasEligible = false;
    let hasVisibleExcluded = false;
    for (let i = 0; i < groups.length; i += 1) {
      const idx = groups[i]!.materialIndex;
      if (idx === undefined || idx < 0 || idx >= srcMat.length) continue;
      if (proxyMats[idx] !== this.excludedMaterial) continue;
      const gMat = srcMat[idx];
      if (!gMat || !gMat.visible) continue;
      const proxy = this.bindProxy(obj, gMat, isWaterSurface, params);
      if (!proxy) {
        hasVisibleExcluded = true;
        continue;
      }
      proxyMats[idx] = proxy;
      hasEligible = true;
    }
    if (!hasEligible) {
      if (hasVisibleExcluded) this.suppressObject(obj);
      return;
    }
    this.proxyArrayUsed += 1;
    this.swapMaterial(obj, srcMat, proxyMats);
  }

  private prepareObject(obj: THREE.Object3D, params: GbufferPassParams): void {
    if (obj instanceof THREE.Sprite || obj instanceof THREE.Points || obj instanceof THREE.Line) {
      const srcMat = obj.material;
      if (!Array.isArray(srcMat) && (!srcMat || !srcMat.visible)) return;
      this.suppressObject(obj);
      return;
    }
    if (!(obj instanceof THREE.Mesh)) return;
    const srcMat = obj.material;
    const isWaterSurface = isWorldWaterMesh(obj);
    if (Array.isArray(srcMat)) {
      this.prepareMaterialArray(obj, srcMat, isWaterSurface, params);
      return;
    }
    if (!srcMat || !srcMat.visible) return;
    const proxy = this.bindProxy(obj, srcMat, isWaterSurface, params);
    if (!proxy) {
      this.suppressObject(obj);
      return;
    }
    this.swapMaterial(obj, srcMat, proxy);
  }

  render(
    target: THREE.WebGLRenderTarget,
    scene: THREE.Scene,
    camera: THREE.Camera,
    surfaceWetness: number,
    puddleCoverage: number,
    windTime: number,
    waveTime: number,
    prevWindTime: number,
    prevWaveTime: number,
    resetMotion: boolean,
    skipPredicate?: (obj: THREE.Object3D) => boolean,
    rainIntensity = 0,
    rippleTime = 0,
  ): number {
    const renderer = this.renderer;
    const { autoUpdate, needsUpdate } = renderer.shadowMap;
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clearColorTmp);

    try {
      const params: GbufferPassParams = {
        surfaceWetness,
        puddleCoverage,
        rainIntensity,
        rippleTime,
        windTime,
        waveTime,
        prevWindTime,
        prevWaveTime,
        resetMotion,
      };
      const visit = (obj: THREE.Object3D): void => {
        if (!obj.visible) return;
        if (skipPredicate && skipPredicate(obj)) {
          if (obj instanceof THREE.Mesh) this.suppressObject(obj);
        } else {
          this.prepareObject(obj, params);
        }
        for (let i = 0; i < obj.children.length; i += 1) visit(obj.children[i]!);
      };
      visit(scene);

      this.frameResetMotion = resetMotion;
      return withRenderState(
        renderer,
        () => {
          scene.background = null;
          renderer.setRenderTarget(target);
          renderer.autoClear = true;
          try {
            renderer.setClearColor(0x000000, 0);
            renderer.clear(true, true, false);
            // Surface proxies must never redraw shadows with their own cutout state.
            renderer.shadowMap.autoUpdate = renderer.shadowMap.needsUpdate = false;
            renderer.render(scene, camera);
          } finally {
            renderer.shadowMap.autoUpdate = autoUpdate;
            renderer.shadowMap.needsUpdate = needsUpdate;
            renderer.setClearColor(this.clearColorTmp, prevClearAlpha);
          }
          return this.swappedMeshes.length;
        },
        scene,
      );
    } finally {
      for (let i = 0; i < this.swappedMeshes.length; i += 1) {
        const mesh = this.swappedMeshes[i]!;
        mesh.material = this.savedMats[i]!;
        let stored = this.prevModelMatrices.get(mesh);
        if (!stored) {
          stored = new THREE.Matrix4();
          this.prevModelMatrices.set(mesh, stored);
        }
        stored.copy(mesh.matrixWorld);
      }
      for (let i = 0; i < this.suppressedDrawables.length; i += 1) {
        this.suppressedDrawables[i]!.material = this.suppressedDrawableMats[i]!;
      }
      for (let i = 0; i < this.proxyArrayUsed; i += 1) this.proxyArrayPool[i]!.length = 0;
      this.proxyArrayUsed = 0;
      this.frameResetMotion = false;
      this.swappedMeshes.length = 0;
      this.savedMats.length = 0;
      this.suppressedDrawables.length = 0;
      this.suppressedDrawableMats.length = 0;
    }
  }
}
