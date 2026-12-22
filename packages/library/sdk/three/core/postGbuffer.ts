import * as THREE from 'three';
import { POST_MATERIAL_DEFAULTS } from '../../spec/post';
import { TERRAIN_ATLAS_VERSION } from '../../spec/surface';
import { WETNESS_TUNING } from '../../spec/wetness';
import { threeAdapter, withRenderState } from './adapter';
import type { AshfoxEntityWetExposureRef } from './worldWetExposure';
import { isWorldWaterMesh } from './worldWaterMount';
import { makeRemapGlslHelper, type ExternalTerrainArraysBinding } from './worldWaterPom';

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

interface TerrainLayerWetEntry {
  readonly wet?: boolean;
  readonly triplanar?: boolean;
  readonly porosity?: number;
  readonly puddleAffinity?: number;
  readonly hasBasinPotential?: boolean;
}

interface TerrainArrayMeta {
  readonly layers?: readonly TerrainLayerWetEntry[];
  readonly hasBasinPotential?: boolean;
  readonly atlasVersion?: number;
  readonly cols?: number;
  readonly rows?: number;
  readonly tilePx?: number;
  readonly layerCount?: number;
  readonly uvScale?: number;
  readonly scatter?: boolean;
  readonly rects?: readonly (readonly [number, number, number, number])[];
}

interface GridAtlasMeta extends TerrainArrayMeta {
  readonly cols: number;
  readonly rows: number;
  readonly tilePx: number;
  readonly layerCount: number;
}

interface MaterialUserData {
  ashfoxPuddleCoverage?: number;
  ashfoxReflectMask?: number;
  ashfoxFlora?: { windSway?: boolean; swayAmplitude?: number };
  ashfoxTerrainArray?: TerrainArrayMeta;
  __ashfoxNormalTex?: THREE.Texture;
  __ashfoxEmissiveArrSlot?: string;
  __ashfoxEmissiveArrGrid?: readonly [number, number];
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

const wetRippleTmp = new THREE.Vector4();

const extractGeneratedWetness = (fragPars: string): string => {
  const start = fragPars.indexOf('// @ashfox:generated-start wetness');
  const endTag = '// @ashfox:generated-end wetness';
  const end = fragPars.indexOf(endTag);
  return start >= 0 && end > start ? fragPars.slice(start, end + endTag.length) : '';
};

const worldWetFloorOf = (obj: THREE.Object3D): number | undefined => {
  const ref = (obj.userData as { __ashfoxWetRoughnessFloorRef?: { value?: number } } | undefined)
    ?.__ashfoxWetRoughnessFloorRef;
  return typeof ref?.value === 'number' && Number.isFinite(ref.value)
    ? Math.max(0, Math.min(1, ref.value))
    : undefined;
};

const packByte = (v: number | undefined): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.round(Math.max(0, Math.min(1, v)) * 255) : 0;

const isPositiveFinite = (v: number | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0;

const isGridAtlas = (meta: TerrainArrayMeta | undefined): meta is GridAtlasMeta =>
  Boolean(
    meta &&
    !meta.rects &&
    isPositiveFinite(meta.cols) &&
    isPositiveFinite(meta.rows) &&
    isPositiveFinite(meta.tilePx) &&
    isPositiveFinite(meta.layerCount),
  );

/** Layer mode: 0 = none, 1 = ashfoxAtlasLayer, 2 = scatter grid, 3 = uv1.y * 255. */
const resolveLayerMode = (
  geometry: THREE.BufferGeometry,
  meta: TerrainArrayMeta | undefined,
  isWater: boolean,
): number => {
  if (isWater || !meta) return 0;
  if (geometry.getAttribute('ashfoxAtlasLayer')) return 1;
  if (isGridAtlas(meta) && meta.scatter) return 2;
  if (isGridAtlas(meta) && geometry.getAttribute('uv1')) return 3;
  return 0;
};

const findAtlasEntryByKey = (
  obj: THREE.Object3D,
  mapKey: '__ashfoxArrCache' | '__ashfoxArrOwners',
  key: string | undefined,
): THREE.Texture | null => {
  if (!key) return null;
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    const map = (cur.userData as Record<string, Map<string, THREE.Texture> | undefined>)[mapKey];
    const tex = map?.get(key);
    if (tex) return tex;
  }
  return null;
};

const findAtlasEntry = (
  obj: THREE.Object3D,
  mapKey: '__ashfoxArrCache' | '__ashfoxArrOwners',
  prefix: 'terrain_ormh' | 'terrain_normal',
  meta: GridAtlasMeta | null,
): THREE.Texture | null =>
  meta
    ? findAtlasEntryByKey(obj, mapKey, `${prefix}|${meta.cols}|${meta.layerCount}|${meta.tilePx}|0`)
    : null;

const findExternalTerrainArrays = (obj: THREE.Object3D): ExternalTerrainArraysBinding | null => {
  for (let cur: THREE.Object3D | null = obj; cur; cur = cur.parent) {
    const ext = (cur.userData as { __ashfoxExtTerrainArr?: ExternalTerrainArraysBinding })
      .__ashfoxExtTerrainArr;
    if (ext) return ext;
  }
  return null;
};

const isArrayTex = (tex: THREE.Texture | null | undefined): tex is THREE.DataArrayTexture =>
  Boolean(tex && (tex as THREE.DataArrayTexture).isDataArrayTexture);

interface ResolvedTerrainSources {
  readonly gridAtlas: GridAtlasMeta | null;
  readonly ormhTex: THREE.Texture | null;
  readonly basinNorm: THREE.Texture | null;
  readonly emissiveTex: THREE.Texture | null;
  readonly emissiveGrid: readonly [number, number] | null;
  readonly arrOrmh: boolean;
  readonly arrNorm: boolean;
  readonly arrEmissive: boolean;
  readonly remapOrmh: boolean;
  readonly remapNorm: boolean;
  readonly remapEmissive: boolean;
  readonly remapTable: Float32Array | null;
}

const resolveTerrainRemap = (
  ext: ExternalTerrainArraysBinding | null,
  ormhTex: THREE.Texture | null,
  basinNorm: THREE.Texture | null,
  emissiveTex: THREE.Texture | null,
  arrOrmh: boolean,
  arrNorm: boolean,
  arrEmissive: boolean,
) => {
  const table = ext?.remapTable ?? null;
  const remapOrmh = Boolean(table && arrOrmh && ormhTex === ext!.mr);
  const remapNorm = Boolean(table && arrNorm && basinNorm === ext!.normal);
  const remapEmissive = Boolean(table && arrEmissive && emissiveTex === ext!.base);
  return {
    remapOrmh,
    remapNorm,
    remapEmissive,
    remapTable: remapOrmh || remapNorm || remapEmissive ? table : null,
  };
};

const resolveTerrainSources = (
  obj: THREE.Mesh,
  std: THREE.MeshStandardMaterial | undefined,
  ud: MaterialUserData,
  isWater: boolean,
): ResolvedTerrainSources => {
  const meta = ud.ashfoxTerrainArray;
  const hasPackedAtlas = Boolean(meta);
  const gridAtlas = !isWater && isGridAtlas(meta) ? meta : null;
  const ext =
    !isWater && (hasPackedAtlas || ud.__ashfoxEmissiveArrGrid)
      ? findExternalTerrainArrays(obj)
      : null;
  const ormhTex = isWater
    ? null
    : hasPackedAtlas
      ? (findAtlasEntry(obj, '__ashfoxArrCache', 'terrain_ormh', gridAtlas) ??
        ext?.mr ??
        std?.roughnessMap ??
        findAtlasEntry(obj, '__ashfoxArrOwners', 'terrain_ormh', gridAtlas))
      : (std?.roughnessMap ?? null);
  const basinNorm =
    !isWater && hasPackedAtlas
      ? (findAtlasEntry(obj, '__ashfoxArrCache', 'terrain_normal', gridAtlas) ??
        ext?.normal ??
        std?.normalMap ??
        ud.__ashfoxNormalTex ??
        findAtlasEntry(obj, '__ashfoxArrOwners', 'terrain_normal', gridAtlas))
      : null;
  const emissiveTex = isWater
    ? null
    : (std?.emissiveMap ??
      findAtlasEntryByKey(obj, '__ashfoxArrCache', ud.__ashfoxEmissiveArrSlot) ??
      (ud.__ashfoxEmissiveArrGrid ? (ext?.base ?? null) : null));
  const arrOrmh = isArrayTex(ormhTex);
  const arrNorm = isArrayTex(basinNorm);
  const arrEmissive = isArrayTex(emissiveTex);
  return {
    gridAtlas,
    ormhTex,
    basinNorm,
    emissiveTex,
    emissiveGrid: arrEmissive ? (ud.__ashfoxEmissiveArrGrid ?? null) : null,
    arrOrmh,
    arrNorm,
    arrEmissive,
    ...resolveTerrainRemap(ext, ormhTex, basinNorm, emissiveTex, arrOrmh, arrNorm, arrEmissive),
  };
};

const buildLayerWetTex = (meta: TerrainArrayMeta): THREE.DataTexture => {
  const layers = meta.layers!;
  const data = new Uint8Array(256 * 4);
  for (let i = 0; i < Math.min(256, layers.length); i += 1) {
    const entry = layers[i]!;
    const wetBit = entry.wet !== false ? 1 : 0;
    const hasBasin =
      meta.hasBasinPotential === true ||
      meta.atlasVersion === TERRAIN_ATLAS_VERSION ||
      entry.hasBasinPotential === true;
    const basinBit = hasBasin ? 2 : 0;
    const triplanarBit = entry.triplanar === true ? 4 : 0;
    data[i * 4] = wetBit | basinBit | triplanarBit;
    data[i * 4 + 1] = hasBasin ? packByte(entry.porosity) : 0;
    data[i * 4 + 2] = hasBasin ? packByte(entry.puddleAffinity) : 0;
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, 256, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
};

interface ProxyVariants {
  byKey?: Map<string, THREE.ShaderMaterial>;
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
  wetRoughnessFloor?: number;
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

const LAYER_MODE_DEFINE: Record<number, string> = {
  1: 'ASHFOX_GBUF_ATLAS_LAYER',
  2: 'ASHFOX_GBUF_SCATTER',
  3: 'ASHFOX_GBUF_UV1_LAYER',
};

const buildProxyDefines = (
  isWater: boolean,
  wetMode: number,
  layerMode: number,
  sources: ResolvedTerrainSources,
): Record<string, number> => {
  const defines: Record<string, number> = {};
  if (isWater) return defines;
  if (wetMode === 1) defines.ASHFOX_GBUF_SKY_EDGE = 1;
  if (wetMode === 2) defines.ASHFOX_GBUF_WET_EXP = 1;
  const layerDefine = LAYER_MODE_DEFINE[layerMode];
  if (layerDefine) defines[layerDefine] = 1;
  if (sources.arrOrmh) defines.ASHFOX_GBUF_ARR_ORMH = 1;
  if (sources.arrNorm) defines.ASHFOX_GBUF_ARR_NORM = 1;
  if (sources.arrEmissive) defines.ASHFOX_GBUF_ARR_EMISSIVE = 1;
  if (sources.remapOrmh) defines.ASHFOX_GBUF_REMAP_ORMH = 1;
  if (sources.remapNorm) defines.ASHFOX_GBUF_REMAP_NORM = 1;
  if (sources.remapEmissive) defines.ASHFOX_GBUF_REMAP_EMISSIVE = 1;
  return defines;
};

const syncTerrainAtlasUniforms = (
  u: Record<string, PostUniformValue>,
  std: THREE.MeshStandardMaterial | undefined,
  sources: ResolvedTerrainSources,
): void => {
  const { gridAtlas, ormhTex, basinNorm } = sources;
  const uvScale = gridAtlas
    ? typeof gridAtlas.uvScale === 'number' && Number.isFinite(gridAtlas.uvScale)
      ? gridAtlas.uvScale
      : (std?.map?.repeat.x ?? 1)
    : 1;
  (u.uTerrainAtlas!.value as THREE.Vector4).set(
    gridAtlas ? gridAtlas.cols : 0,
    gridAtlas ? gridAtlas.rows : 0,
    gridAtlas ? gridAtlas.tilePx : 0,
    gridAtlas ? gridAtlas.layerCount : 0,
  );
  u.uAtlasUvScale!.value = uvScale;
  (u.uAtlasFlipY!.value as THREE.Vector2).set(basinNorm?.flipY ? 1 : 0, ormhTex?.flipY ? 1 : 0);
};

const syncProxyWetness = (
  u: Record<string, PostUniformValue>,
  src: THREE.Material,
  ud: MaterialUserData,
  std: THREE.MeshStandardMaterial | undefined,
  isWater: boolean,
  wetMode: number,
  surfaceWetness: number,
  puddleCoverage: number,
  rainIntensity: number,
  wetRoughnessFloor: number | undefined,
  ormhTex: THREE.Texture | null,
  layerWet: { readonly tex: THREE.DataTexture; readonly active: number },
  fallbackTex: THREE.DataTexture,
): void => {
  const hasPackedAtlas = Boolean(ud.ashfoxTerrainArray);
  const rough = std ? std.roughness : readUniformFloat(src, 'roughness', 0.85);
  // glTF packed terrain sets metallicFactor=1 as a multiplier for orm.b (0 on dielectrics).
  const metal = hasPackedAtlas ? 0 : std ? std.metalness : readUniformFloat(src, 'metalness', 0);
  const hasMatPuddle = typeof ud.ashfoxPuddleCoverage === 'number';
  const puddle = hasMatPuddle
    ? ud.ashfoxPuddleCoverage!
    : readUniformFloat(src, 'uAshfoxPuddleCoverage', puddleCoverage);
  const wet = readUniformFloat(src, 'uAshfoxSurfaceWetness', surfaceWetness);
  const rain = readUniformFloat(src, 'uAshfoxRainIntensity', rainIntensity);
  // Without a bound ORMH atlas, keep uncrushed dielectric base roughness for wet/puddle parity.
  const baseRough = isWater
    ? Math.min(rough, 0.06)
    : hasPackedAtlas && !ormhTex
      ? Math.max(rough, 0.82)
      : Math.max(0.04, Math.min(1, rough));
  u.uRoughness!.value = baseRough;
  u.uMetalness!.value = Math.max(0, Math.min(1, metal));
  u.uPuddleCoverage!.value = isWater ? 0 : Math.max(0, Math.min(1, puddle));
  u.uHasMaterialPuddle!.value = hasMatPuddle ? 1 : 0;
  u.uSurfaceWetness!.value = Math.max(0, Math.min(1, wet));
  u.uRainIntensity!.value = isWater ? 0 : Math.max(0, Math.min(1, rain));
  u.uWetExposureMode!.value = isWater ? 0 : wetMode;
  readUniformVec4(
    src,
    'uAshfoxWetTuning',
    u.uWetTuning!.value as THREE.Vector4,
    DEFAULT_WET_TUNING,
  );
  if (wetRoughnessFloor !== undefined && readUniform(src, 'uAshfoxWetTuning') === undefined) {
    (u.uWetTuning!.value as THREE.Vector4).z = wetRoughnessFloor;
  }
  readUniformVec4(src, 'uAshfoxWetRipple', wetRippleTmp, DEFAULT_WET_RIPPLE);
  (u.uWetRippleParams!.value as THREE.Vector2).set(wetRippleTmp.x, wetRippleTmp.y);
  u.uWetDryCutoff!.value = wetRippleTmp.w;
  u.uHasPackedOrmh!.value = ormhTex ? 1 : 0;
  u.uHasLayerWetTex!.value = layerWet.active;
  u.uLayerWetTex!.value = layerWet.tex;
  setTexUniform(u, 'uHasRoughnessMap', 'uRoughnessMap', ormhTex, fallbackTex);
};

const syncProxyNormals = (
  u: Record<string, PostUniformValue>,
  src: THREE.Material,
  isWater: boolean,
  basinNorm: THREE.Texture | null,
  waveTime: number,
  prevWaveTime: number,
  rippleTime: number,
  resetMotion: boolean,
  fallbackTex: THREE.DataTexture,
): void => {
  const rippleVal = readUniform(src, 'uRippleMap');
  const rippleTex = rippleVal instanceof THREE.Texture ? rippleVal : null;
  const waveHeight = Math.max(0, readUniformFloat(src, 'uWaveHeight', 0));
  const chop = Math.max(0.25, Math.min(2.5, readUniformFloat(src, 'uChoppiness', 0.35) / 0.35));
  const rippleGain = isWater ? Math.min(0.45, Math.max(0.08, waveHeight * chop * 0.42)) : 0;
  (u.uRippleParams!.value as THREE.Vector3).set(rippleGain, 0, 0);
  const matWaveTime = readUniformFloat(src, 'uTime', waveTime);
  u.uWaveHeight!.value = waveHeight;
  u.uWaveTime!.value = matWaveTime;
  u.uWavePrevTime!.value = resetMotion ? matWaveTime : prevWaveTime;
  u.uRippleTime!.value = isWater
    ? matWaveTime * Math.max(0, readUniformFloat(src, 'uFlowSpeed', 1))
    : readUniformFloat(src, 'uAshfoxRippleTime', rippleTime);
  const useRipple = isWater && rippleTex && readUniformFloat(src, 'uHasRippleMap', 0) > 0.5;
  u.uHasBasinNormal!.value = basinNorm ? 1 : 0;
  setTexUniform(u, 'uHasNormalMap', 'uNormalMap', useRipple ? rippleTex : basinNorm, fallbackTex);
};

const hasExplicitEmissive = (ud: {
  ashfoxEmissive?: { intensity?: number; color?: readonly [number, number, number] };
}): boolean => Boolean(ud.ashfoxEmissive?.color && typeof ud.ashfoxEmissive.intensity === 'number');

const usesLampVertexColor = (src: THREE.Material, geometry: THREE.BufferGeometry): boolean => {
  const ud = src.userData as {
    ashfoxLampGlow?: unknown;
    ashfoxEmissive?: { intensity?: number; color?: readonly [number, number, number] };
  };
  return Boolean(
    ud.ashfoxLampGlow &&
    typeof ud.ashfoxLampGlow === 'object' &&
    src.vertexColors === true &&
    !hasExplicitEmissive(ud) &&
    geometry.getAttribute('color'),
  );
};

const syncProxyEmissive = (
  u: Record<string, PostUniformValue>,
  ud: {
    ashfoxEmissive?: { intensity?: number; color?: readonly [number, number, number] };
  },
  std: THREE.MeshStandardMaterial | undefined,
  lampColor: boolean,
): void => {
  const col = u.uEmissiveColor!.value as THREE.Color;
  if (hasExplicitEmissive(ud)) {
    const e = ud.ashfoxEmissive!;
    col.setRGB(e.color![0], e.color![1], e.color![2]);
    u.uEmissiveIntensity!.value = Math.max(0, e.intensity!);
  } else if (std) {
    col.copy(std.emissive);
    u.uEmissiveIntensity!.value = Math.max(0, std.emissiveIntensity);
  } else {
    col.setRGB(0, 0, 0);
    u.uEmissiveIntensity!.value = 0;
  }
  u.uEmissiveVertexColor!.value = lampColor ? 1 : 0;
};

/** Shared G-buffer proxy cache and MRT render pass for AshfoxPostGraph. */
export class PostGbufferPass {
  private readonly proxies = new Map<THREE.Material, ProxyVariants>();
  private readonly layerWetCache = new Map<THREE.Material, THREE.DataTexture>();
  private readonly disposeHooks = new Map<THREE.Material, () => void>();
  private readonly prevModelMatrices = new WeakMap<THREE.Object3D, THREE.Matrix4>();
  private readonly swappedMeshes: THREE.Mesh[] = [];
  private readonly savedMats: (THREE.Material | THREE.Material[])[] = [];
  private readonly suppressedSprites: THREE.Sprite[] = [];
  private readonly suppressedSpriteMats: THREE.SpriteMaterial[] = [];
  private readonly suppressedDrawables: (THREE.Mesh | THREE.Points | THREE.Line)[] = [];
  private readonly suppressedDrawableMats: (THREE.Material | THREE.Material[])[] = [];
  private readonly proxyArrayPool: THREE.Material[][] = [];
  private readonly excludedMaterial = new THREE.SpriteMaterial({ visible: false });
  private readonly clearColorTmp = new THREE.Color();
  private proxyArrayUsed = 0;
  private frameResetMotion = false;

  constructor(
    private readonly renderer: THREE.WebGLRenderer,
    private readonly vertShader: string,
    fragShader: string,
    private readonly fallbackTex: THREE.DataTexture,
    private readonly currUnjitteredViewProj: THREE.Matrix4,
    private readonly prevUnjitteredViewProj: THREE.Matrix4,
  ) {
    const aerial = threeAdapter().shaders.aerial;
    this.fragShader = `${aerial.surfaceFilm}\n${extractGeneratedWetness(aerial.fragPars)}\n${fragShader}`;
  }
  private readonly fragShader: string;

  private trackSourceDispose(src: THREE.Material): void {
    if (this.disposeHooks.has(src)) return;
    const onDispose = () => {
      src.removeEventListener('dispose', onDispose);
      this.disposeHooks.delete(src);
      this.disposeSourceOwned(src);
    };
    this.disposeHooks.set(src, onDispose);
    src.addEventListener('dispose', onDispose);
  }

  private disposeSourceOwned(src: THREE.Material): void {
    const wetTex = this.layerWetCache.get(src);
    if (wetTex) {
      wetTex.dispose();
      this.layerWetCache.delete(src);
    }
    const variants = this.proxies.get(src);
    if (variants?.byKey) {
      for (const mat of variants.byKey.values()) mat.dispose();
      variants.byKey.clear();
    }
    this.proxies.delete(src);
  }

  private getLayerWetTex(
    src: THREE.Material,
    meta: TerrainArrayMeta | undefined,
  ): { readonly tex: THREE.DataTexture; readonly active: number } {
    if (!meta?.layers || meta.layers.length === 0) return { tex: this.fallbackTex, active: 0 };
    const cached = this.layerWetCache.get(src);
    if (cached) return { tex: cached, active: 1 };
    const tex = buildLayerWetTex(meta);
    this.layerWetCache.set(src, tex);
    this.trackSourceDispose(src);
    return { tex, active: 1 };
  }

  dispose(): void {
    for (const [src, onDispose] of this.disposeHooks) {
      src.removeEventListener('dispose', onDispose);
    }
    this.disposeHooks.clear();
    for (const tex of this.layerWetCache.values()) tex.dispose();
    this.layerWetCache.clear();
    for (const variants of this.proxies.values()) {
      if (!variants.byKey) continue;
      for (const mat of variants.byKey.values()) mat.dispose();
      variants.byKey.clear();
    }
    this.proxies.clear();
    this.excludedMaterial.dispose();
  }

  private getOrCreateProxy(
    source: THREE.Material,
    isWater: boolean,
    lampColor: boolean,
    wetMode: number,
    layerMode: number,
    sources: ResolvedTerrainSources,
  ): THREE.ShaderMaterial {
    let variants = this.proxies.get(source);
    if (!variants) {
      variants = {};
      this.proxies.set(source, variants);
      this.trackSourceDispose(source);
    }
    const arrBits =
      (sources.arrOrmh ? 1 : 0) |
      (sources.arrNorm ? 2 : 0) |
      (sources.arrEmissive ? 4 : 0) |
      (sources.remapOrmh ? 8 : 0) |
      (sources.remapNorm ? 16 : 0) |
      (sources.remapEmissive ? 32 : 0);
    const key = isWater ? 'w' : `${lampColor ? 1 : 0}|${wetMode}|${layerMode}|${arrBits}`;
    variants.byKey ??= new Map();
    const existing = variants.byKey.get(key);
    if (existing) return existing;
    const defines = buildProxyDefines(isWater, wetMode, layerMode, sources);
    const hasRemap = Boolean(sources.remapTable);
    const mat = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: this.vertShader,
      fragmentShader: hasRemap
        ? `${makeRemapGlslHelper('uLayerRemap', 'ashfoxMapGbufLayer')}\n${this.fragShader}`
        : this.fragShader,
      defines,
      side: source.side,
      vertexColors: lampColor,
      depthTest: true,
      depthWrite: true,
      blending: THREE.NoBlending,
      toneMapped: false,
      uniforms: {
        ...(hasRemap ? { uLayerRemap: { value: sources.remapTable! } } : {}),
        uRoughness: { value: POST_MATERIAL_DEFAULTS.roughness },
        uMetalness: { value: 0 },
        uPuddleCoverage: { value: POST_MATERIAL_DEFAULTS.puddleCoverage },
        uHasMaterialPuddle: { value: 0 },
        uReflectMask: { value: POST_MATERIAL_DEFAULTS.reflectMask },
        uSurfaceWetness: { value: 0 },
        uRainIntensity: { value: 0 },
        uWetRippleParams: {
          value: new THREE.Vector2(WETNESS_TUNING.rippleFrequency, WETNESS_TUNING.rippleSpeed),
        },
        uWetTuning: { value: DEFAULT_WET_TUNING.clone() },
        uWetDryCutoff: { value: WETNESS_TUNING.skyExposureDryCutoff },
        uWetExposureMode: { value: isWater ? 0 : wetMode },
        uEntityWetExposure: { value: 1 },
        uHasPackedOrmh: { value: 0 },
        uHasBasinNormal: { value: 0 },
        uHasLayerWetTex: { value: 0 },
        uLayerWetTex: { value: this.fallbackTex },
        uTerrainAtlas: { value: new THREE.Vector4(0, 0, 0, 0) },
        uAtlasUvScale: { value: 1 },
        uAtlasFlipY: { value: new THREE.Vector2(0, 0) },
        uAlphaTest: { value: 0 },
        uHasMap: { value: 0 },
        uMap: { value: this.fallbackTex },
        uHasRoughnessMap: { value: 0 },
        uRoughnessMap: { value: sources.arrOrmh ? sources.ormhTex! : this.fallbackTex },
        uHasNormalMap: { value: 0 },
        uNormalMap: { value: sources.arrNorm ? sources.basinNorm! : this.fallbackTex },
        uRippleParams: { value: new THREE.Vector3(0, 0, 0) },
        uRippleTime: { value: 0 },
        uHasEmissiveMap: { value: 0 },
        uEmissiveMap: { value: sources.arrEmissive ? sources.emissiveTex! : this.fallbackTex },
        uEmissiveArrGrid: { value: new THREE.Vector2(1, 1) },
        uEmissiveColor: { value: new THREE.Color(0, 0, 0) },
        uEmissiveIntensity: { value: 0 },
        uEmissiveVertexColor: { value: lampColor ? 1 : 0 },
        uIsTransparent: { value: 0 },
        uStaticAo: { value: POST_MATERIAL_DEFAULTS.ao },
        uPomDepthM: { value: 0 },
        uPrevModelMatrix: { value: new THREE.Matrix4() },
        uCurrUnjitteredViewProj: { value: this.currUnjitteredViewProj },
        uPrevViewProj: { value: this.prevUnjitteredViewProj },
        uWindTime: { value: 0 },
        uWindPrevTime: { value: 0 },
        uWindAmp: { value: 0 },
        uWaveHeight: { value: 0 },
        uWaveTime: { value: 0 },
        uWavePrevTime: { value: 0 },
        uIsWater: { value: isWater ? 1 : 0 },
      },
    });
    const cacheTag = `ashfox_post_gbuffer_v3_${key}`;
    mat.customProgramCacheKey = () => cacheTag;
    mat.onBeforeRender = (_renderer, _scene, _camera, _geometry, object) => {
      const prevMat = this.prevModelMatrices.get(object);
      const uPrev = mat.uniforms.uPrevModelMatrix!.value as THREE.Matrix4;
      uPrev.copy(prevMat && !this.frameResetMotion ? prevMat : object.matrixWorld);
      const ref = (object.userData as { __ashfoxEntityWetExposureRef?: AshfoxEntityWetExposureRef })
        .__ashfoxEntityWetExposureRef;
      if (ref) mat.uniforms.uEntityWetExposure!.value = ref.value;
      mat.uniformsNeedUpdate = true;
    };
    variants.byKey.set(key, mat);
    return mat;
  }

  private syncProxy(
    proxy: THREE.ShaderMaterial,
    src: THREE.Material,
    sources: ResolvedTerrainSources,
    isWater: boolean,
    lampColor: boolean,
    wetMode: number,
    surfaceWetness: number,
    puddleCoverage: number,
    rainIntensity: number,
    rippleTime: number,
    wetRoughnessFloor: number | undefined,
    windTime: number,
    waveTime: number,
    prevWindTime: number,
    prevWaveTime: number,
    resetMotion: boolean,
  ): void {
    const u = proxy.uniforms as Record<string, PostUniformValue>;
    const std = src instanceof THREE.MeshStandardMaterial ? src : undefined;
    const ud = src.userData as MaterialUserData;
    const meta = ud.ashfoxTerrainArray;
    const hasPackedAtlas = Boolean(meta);
    const { ormhTex, basinNorm } = sources;
    const layerWet =
      !isWater && hasPackedAtlas
        ? this.getLayerWetTex(src, meta)
        : { tex: this.fallbackTex, active: 0 };
    syncTerrainAtlasUniforms(u, std, sources);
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
      surfaceWetness,
      puddleCoverage,
      rainIntensity,
      wetRoughnessFloor,
      ormhTex,
      layerWet,
      this.fallbackTex,
    );
    // Water is not a puddle and carries uStaticAo = 0 as an exact RGBA8 sentinel so composite SSR
    // skips pixels already shaded by worldWater (avoiding double-composited sky/horizon seams).
    u.uReflectMask!.value = Math.max(0, Math.min(1, reflectMask));
    u.uIsTransparent!.value = isTransparent ? 1 : 0;
    u.uAlphaTest!.value = std ? std.alphaTest : src.alphaTest;
    u.uStaticAo!.value = isWater ? 0 : Math.max(1 / 255, std && std.aoMap ? std.aoMapIntensity : 1);
    u.uPomDepthM!.value =
      typeof ud.pomDepthM === 'number' && Number.isFinite(ud.pomDepthM)
        ? Math.max(0, Math.min(0.05, ud.pomDepthM))
        : 0;
    u.uIsWater!.value = isWater ? 1 : 0;
    u.uWindAmp!.value = ud.ashfoxFlora?.windSway ? (ud.ashfoxFlora.swayAmplitude ?? 0.08) : 0;
    u.uWindTime!.value = windTime;
    u.uWindPrevTime!.value = resetMotion ? windTime : prevWindTime;
    setTexUniform(u, 'uHasMap', 'uMap', std?.map, this.fallbackTex);
    syncProxyNormals(
      u,
      src,
      isWater,
      basinNorm,
      waveTime,
      prevWaveTime,
      rippleTime,
      resetMotion,
      this.fallbackTex,
    );
    if (sources.emissiveGrid) {
      (u.uEmissiveArrGrid!.value as THREE.Vector2).set(
        sources.emissiveGrid[0],
        sources.emissiveGrid[1],
      );
    }
    if (sources.remapTable && u.uLayerRemap) {
      u.uLayerRemap.value = sources.remapTable;
    }
    setTexUniform(u, 'uHasEmissiveMap', 'uEmissiveMap', sources.emissiveTex, this.fallbackTex);
    syncProxyEmissive(u, ud, std, lampColor);
  }

  private suppressObject(obj: THREE.Sprite | THREE.Mesh | THREE.Points | THREE.Line): void {
    if (obj instanceof THREE.Sprite) {
      this.suppressedSprites.push(obj);
      this.suppressedSpriteMats.push(obj.material);
      obj.material = this.excludedMaterial;
      return;
    }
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

  private bindProxy(
    obj: THREE.Mesh,
    srcMat: THREE.Material,
    geometry: THREE.BufferGeometry,
    isWaterSurface: boolean,
    params: GbufferPassParams,
  ): THREE.ShaderMaterial | null {
    if (!isMaterialEligible(srcMat, isWaterSurface)) return null;
    const isWater = isWaterMaterial(srcMat, isWaterSurface);
    const lampColor = !isWater && usesLampVertexColor(srcMat, geometry);
    const wetMode = isWater ? 0 : resolveWetExposureMode(obj, geometry);
    const std = srcMat instanceof THREE.MeshStandardMaterial ? srcMat : undefined;
    const ud = srcMat.userData as MaterialUserData;
    const sources = resolveTerrainSources(obj, std, ud, isWater);
    const layerMode = resolveLayerMode(geometry, ud.ashfoxTerrainArray, isWater);
    const proxy = this.getOrCreateProxy(srcMat, isWater, lampColor, wetMode, layerMode, sources);
    this.syncProxy(
      proxy,
      srcMat,
      sources,
      isWater,
      lampColor,
      wetMode,
      params.surfaceWetness,
      params.puddleCoverage,
      params.rainIntensity,
      params.rippleTime,
      params.wetRoughnessFloor,
      params.windTime,
      params.waveTime,
      params.prevWindTime,
      params.prevWaveTime,
      params.resetMotion,
    );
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
      const proxy = this.bindProxy(obj, gMat, obj.geometry, isWaterSurface, params);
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
    const proxy = this.bindProxy(obj, srcMat, obj.geometry, isWaterSurface, params);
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
    const prevClearAlpha = renderer.getClearAlpha();
    renderer.getClearColor(this.clearColorTmp);
    let swapped = 0;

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
        const prevFloor = params.wetRoughnessFloor;
        const localFloor = worldWetFloorOf(obj);
        if (localFloor !== undefined) params.wetRoughnessFloor = localFloor;
        if (skipPredicate && skipPredicate(obj)) {
          if (obj instanceof THREE.Mesh) this.suppressObject(obj);
        } else {
          this.prepareObject(obj, params);
        }
        for (let i = 0; i < obj.children.length; i += 1) visit(obj.children[i]!);
        params.wetRoughnessFloor = prevFloor;
      };
      visit(scene);

      this.frameResetMotion = resetMotion;
      swapped = withRenderState(
        renderer,
        () => {
          scene.background = null;
          renderer.setRenderTarget(target);
          renderer.autoClear = true;
          try {
            renderer.setClearColor(0x000000, 0);
            renderer.clear(true, true, false);
            renderer.render(scene, camera);
          } finally {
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
      for (let i = 0; i < this.suppressedSprites.length; i += 1) {
        this.suppressedSprites[i]!.material = this.suppressedSpriteMats[i]!;
      }
      for (let i = 0; i < this.suppressedDrawables.length; i += 1) {
        this.suppressedDrawables[i]!.material = this.suppressedDrawableMats[i]!;
      }
      for (let i = 0; i < this.proxyArrayUsed; i += 1) this.proxyArrayPool[i]!.length = 0;
      this.proxyArrayUsed = 0;
      this.frameResetMotion = false;
      this.swappedMeshes.length = 0;
      this.savedMats.length = 0;
      this.suppressedSprites.length = 0;
      this.suppressedSpriteMats.length = 0;
      this.suppressedDrawables.length = 0;
      this.suppressedDrawableMats.length = 0;
    }
    return swapped;
  }
}
