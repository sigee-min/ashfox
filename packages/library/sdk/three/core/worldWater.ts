import { createAerialUniforms } from './worldAtmo';
import * as THREE from 'three';
import { type AtmoTuningSpec, WORLD_ATMO_TUNING } from '../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import {
  WORLD_WATER_DEFAULT_SETTINGS,
  WORLD_WATER_TUNING,
  type WaterFoamStyle,
  type WaterTuningSpec,
} from '../../spec/water';
import type { ResolvedWater } from '../../spec/worldManifest';
import { DEPTH_SURFACE_NEUTRAL_DEFAULTS, DEPTH_SURFACE_TUNING } from '../../spec/depthSurface';
import { threeAdapter } from './adapter';
import { CLOUD_VOLUME_CONFIG } from './cloudVolume';
import ddaGlsl from '../adapters/v185/shaders/voxelGi/dda.glsl';
import { createEmptyRay3DTex } from './voxelGi/rayGrid';
import type { Phase2RayUniforms } from './temporalCamera/frame/contracts';
import {
  ThreeWaterSnapshotPool,
  type WaterSnapshotStats,
  type WaterSsrHandoff,
} from './depthSurface';
import type { AshfoxExportedWaterConfig } from './worldTypes';

export { ThreeWaterSnapshotPool, type WaterSnapshotStats, type WaterSsrHandoff };

const FOAM_STYLE_CODE: Readonly<Record<WaterFoamStyle, number>> = {
  none: 0,
  contact: 1,
  surf: 2,
  rapids: 3,
};
const DEFAULT_FOAM_PERSISTENCE_S = 1.8;
const DEFAULT_CHOPPINESS = 0.35;

function buildWaterCloudUniforms(atmo: AtmoTuningSpec) {
  const len = Math.hypot(CLOUD_VOLUME_CONFIG.baseWindDirX, CLOUD_VOLUME_CONFIG.baseWindDirZ);
  return {
    uCloudAltitude: { value: atmo.defaultCloudAltitude },
    uCloudWindDir: {
      value: new THREE.Vector2(
        CLOUD_VOLUME_CONFIG.baseWindDirX / len,
        CLOUD_VOLUME_CONFIG.baseWindDirZ / len,
      ),
    },
    uCloudWindSpeed: { value: CLOUD_VOLUME_CONFIG.baseWindSpeedMps },
    uCloudTime: { value: 0 },
    uCloudStorm: { value: 0 },
    uCloudFieldTex: { value: null },
    uCloudFieldWindow: {
      value: new THREE.Vector4(0, 0, 1 / CLOUD_VOLUME_CONFIG.fieldSpanM, atmo.defaultCloudAltitude),
    },
    uCloudFieldReady: { value: 0 },
  };
}
const RENDERER_ANISOTROPY_CACHE = new WeakMap<THREE.WebGLRenderer, number>();

function cachedWaterAnisotropy(renderer: THREE.WebGLRenderer): number {
  let limit = RENDERER_ANISOTROPY_CACHE.get(renderer);
  if (limit === undefined) {
    limit = Math.max(1, Math.min(8, renderer.capabilities.getMaxAnisotropy()));
    RENDERER_ANISOTROPY_CACHE.set(renderer, limit);
  }
  return limit;
}

type WaterRgb = readonly [number, number, number];

interface WaterShaderOptions {
  readonly waterTuning?: WaterTuningSpec;
  readonly atmoTuning?: AtmoTuningSpec;
  readonly resolved?: ResolvedWater;
  readonly quality?: LookQualityTier;
  readonly worldFlowSpeed?: number;
  readonly hasSkyExposure?: boolean;
  readonly hasSkyAccess?: boolean;
  readonly hasDepth?: boolean;
}

const rgbUniform = (value: WaterRgb): THREE.IUniform<THREE.Vector3> => ({
  value: new THREE.Vector3(value[0], value[1], value[2]),
});

function resolveWaterTuning(opts?: WaterShaderOptions): WaterTuningSpec {
  const base = opts?.waterTuning ?? WORLD_WATER_TUNING;
  const resolved: ResolvedWater | undefined = opts?.resolved;
  if (!resolved) return base;
  return {
    ...base,
    fresnelF0: resolved.fresnelF0 ?? DEPTH_SURFACE_TUNING.waterFresnelF0,
    fresnelMax: resolved.fresnelMax ?? DEPTH_SURFACE_TUNING.waterFresnelMax,
    minSurfaceAlpha: resolved.minSurfaceAlpha,
    roughness: resolved.ggxRoughness,
    toksvigDistMeters: resolved.toksvigDistMeters,
    toksvigRoughnessGain: resolved.toksvigRoughnessGain,
  };
}

function buildWaterOpticsUniforms(opts?: WaterShaderOptions): Record<string, THREE.IUniform> {
  const water = opts?.waterTuning ?? WORLD_WATER_TUNING;
  const resolved: ResolvedWater | undefined = opts?.resolved;
  return {
    uWaterShallowCol: rgbUniform(resolved ? resolved.scatterAlbedo : water.shallowScatter),
    uWaterAbsorbCoeff: rgbUniform(
      resolved ? resolved.extinctionPerMeter : water.extinctionPerMeter,
    ),
    uWaterShoreAbsorbCoeff: rgbUniform(
      resolved?.shoreExtinctionPerMeter ?? water.extinctionPerMeter,
    ),
    uWaterSssTint: rgbUniform(water.sssTint),
  };
}

function extractWaterMap(
  meshes: Set<THREE.Mesh>,
  slot: 'normalMap' | 'envMap',
): THREE.Texture | null {
  for (const mesh of meshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const tex = (m as THREE.MeshStandardMaterial)?.[slot];
      if (tex) return tex;
    }
  }
  return null;
}

export const extractWaterRippleMap = (meshes: Set<THREE.Mesh>): THREE.Texture | null =>
  extractWaterMap(meshes, 'normalMap');

export function applyWaterEnvMap(
  uniforms: Record<string, THREE.IUniform>,
  envMap?: THREE.Texture | null,
): void {
  const isEquirect = Boolean(envMap && envMap.mapping === THREE.EquirectangularReflectionMapping);
  uniforms.uEnvMap!.value = isEquirect ? envMap : null;
  uniforms.uHasEnvMap!.value = isEquirect ? 1 : 0;
}

/** Zero-alloc setter for pre-resolved #3035 SSR handoff onto a water material. */
export function applyWaterSsrHandoff(
  uniforms: Record<string, THREE.IUniform>,
  ssrTexture: THREE.Texture | null,
  weight: number = DEPTH_SURFACE_NEUTRAL_DEFAULTS.ssrWeight,
): void {
  if (uniforms.uHasExternalSsr) uniforms.uHasExternalSsr.value = ssrTexture ? 1 : 0;
  if (uniforms.uSsrColorMap) uniforms.uSsrColorMap.value = ssrTexture;
  if (uniforms.uSsrWeight) uniforms.uSsrWeight.value = weight;
}

export function applyWaterUniformConfig(
  uniforms: Record<string, THREE.IUniform>,
  cfg?: AshfoxExportedWaterConfig,
  resolved?: ResolvedWater,
  worldFlowSpeed?: number,
): void {
  const d = WORLD_WATER_DEFAULT_SETTINGS;
  const speed = worldFlowSpeed ?? cfg?.flowSpeed ?? d.flowSpeed;
  uniforms.uMotionSpeed!.value = speed;
  uniforms.uFlowSpeed!.value = speed * (resolved?.flowSpeedScale ?? 1);
  uniforms.uClarity!.value = resolved?.clarity ?? d.clarity;
  uniforms.uWaveHeight!.value = resolved?.waveScale ?? d.waveHeight;
  uniforms.uRefraction!.value = resolved?.refractionStrength ?? d.refraction;
  uniforms.uFoamStrength!.value = resolved?.foamStrength ?? d.foamStrength;
  uniforms.uFoamStyle!.value = FOAM_STYLE_CODE[resolved?.foamStyle ?? 'contact'];
  uniforms.uFoamBandWidthM!.value =
    resolved?.foamBandWidthM ?? WORLD_WATER_TUNING.contactFoamDepthM;
  uniforms.uFoamPersistenceS!.value = resolved?.foamPersistenceS ?? DEFAULT_FOAM_PERSISTENCE_S;
  uniforms.uChoppiness!.value = resolved?.choppiness ?? DEFAULT_CHOPPINESS;
  if (resolved) {
    (uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).fromArray(resolved.extinctionPerMeter);
    (uniforms.uWaterShoreAbsorbCoeff!.value as THREE.Vector3).fromArray(
      resolved.shoreExtinctionPerMeter,
    );
    (uniforms.uWaterShallowCol!.value as THREE.Vector3).fromArray(resolved.scatterAlbedo);
  }
  uniforms.uCausticsStrength!.value = resolved?.causticStrength ?? d.causticsStrength;
  uniforms.uGodRayStrength!.value =
    resolved?.godRayStrength ?? cfg?.godRayStrength ?? d.godRayStrength;
  uniforms.uUnderwaterClarity!.value =
    resolved?.underwaterClarity ?? cfg?.underwaterClarity ?? d.underwaterClarity;
}

const WATER_REFLECTION_MISS_GLSL = `
#define ASHFOX_WATER_REFLECTION_MISS_HOOK 1
${ddaGlsl}
vec3 ashfoxWaterReflectionMiss(vec3 worldPos, vec3 reflDir, vec3 envResult) {
  if (uAshfoxRayReady < 0.5 || uAshfoxRayMaxSteps <= 0) return envResult;
  vec3 hAlb;
  vec3 hEm;
  vec3 hN;
  float hDist;
  int st = ashfoxTraceVoxelDda(
    worldPos + vec3(0.0, 0.12, 0.0),
    reflDir,
    uAshfoxRayMaxReach,
    0.05,
    hAlb,
    hEm,
    hN,
    hDist
  );
  if (st == 2) {
    vec3 hitCol = ashfoxShadeVoxelRayHit(hAlb, hEm, hN, uSunDir, uSunColor * max(uDaylight, 0.12));
    float distFade = 1.0 - smoothstep(uAshfoxRayMaxReach * 0.72, uAshfoxRayMaxReach, hDist);
    return mix(envResult, hitCol, distFade);
  }
  return envResult;
}
`;

let waterFallbackRay3D: THREE.Data3DTexture | null = null;
const sharedWaterRayFallback = (): THREE.Data3DTexture =>
  (waterFallbackRay3D ??= createEmptyRay3DTex());

const upgradeWaterVertToGlsl3 = (src: string): string =>
  src.replace(/\battribute\b/g, 'in').replace(/\bvarying\b/g, 'out');

function buildWorldWaterFragmentShader(opts?: WaterShaderOptions): string {
  const water = resolveWaterTuning(opts);
  const raw = `${threeAdapter().shaders.waterHeader(water)}${threeAdapter().shaders.worldWaterFrag}`;
  const glsl3 = raw
    .replace(/\bvarying\b/g, 'in')
    .replace(/\btexture2D\(/g, 'texture(')
    .replace(
      /#include\s+<colorspace_fragment>/g,
      'ashfoxWaterOutColor = linearToOutputTexel(ashfoxWaterOutColor);',
    )
    .replace(/\bgl_FragColor\b/g, 'ashfoxWaterOutColor');
  return `out vec4 ashfoxWaterOutColor;\n${glsl3.replace(
    '// @ashfox:hook waterReflectionMiss',
    `${WATER_REFLECTION_MISS_GLSL}\n// @ashfox:hook waterReflectionMiss`,
  )}`;
}

/** Zero-alloc setter syncing resident 1 m voxel DDA ray uniforms onto a water material. */
export function applyWaterRayUniforms(
  uniforms: Record<string, THREE.IUniform>,
  ray?: Phase2RayUniforms,
): void {
  if (!ray || !uniforms.uAshfoxRayReady) return;
  uniforms.uAshfoxRayIndirection3D!.value = ray.uAshfoxRayIndirection3D.value;
  uniforms.uAshfoxRayGeom3D!.value = ray.uAshfoxRayGeom3D.value;
  uniforms.uAshfoxRayEmissive3D!.value = ray.uAshfoxRayEmissive3D.value;
  (uniforms.uAshfoxRayOriginBrick!.value as THREE.Vector3).copy(ray.uAshfoxRayOriginBrick.value);
  (uniforms.uAshfoxRayIndirSize!.value as THREE.Vector3).copy(ray.uAshfoxRayIndirSize.value);
  (uniforms.uAshfoxRayPoolBricks!.value as THREE.Vector3).copy(ray.uAshfoxRayPoolBricks.value);
  uniforms.uAshfoxRayReady!.value = ray.uAshfoxRayReady.value;
  uniforms.uAshfoxRayMaxSteps!.value = ray.uAshfoxRayMaxSteps.value;
  uniforms.uAshfoxRayMaxReach!.value = ray.uAshfoxRayMaxReach.value;
  (uniforms.uAshfoxRaySkyBounce!.value as THREE.Vector3).copy(ray.uAshfoxRaySkyBounce.value);
  (uniforms.uAshfoxRayGroundBounce!.value as THREE.Vector3).copy(ray.uAshfoxRayGroundBounce.value);
}

export function createAshfoxWaterMaterial(
  meshes: Set<THREE.Mesh>,
  cfg?: AshfoxExportedWaterConfig,
  opts?: WaterShaderOptions,
): THREE.ShaderMaterial {
  const ripple = extractWaterRippleMap(meshes);
  const hasDepth =
    opts?.hasDepth ?? [...meshes].every((m) => Boolean(m.geometry?.getAttribute('_water_depth')));
  const hasSkyEdge = [...meshes].every((m) => Boolean(m.geometry?.getAttribute('_sky_edge')));
  const hasSkyAccess = opts?.hasSkyAccess ?? hasSkyEdge;
  const hasSkyExposure = opts?.hasSkyExposure ?? (meshes.size > 0 && hasSkyEdge);
  const d = WORLD_WATER_DEFAULT_SETTINGS;
  const qualitySpec: LookQualitySpec = LOOK_QUALITY_TIERS[opts?.quality ?? 'balanced'];
  const causticOctaves = qualitySpec.waterCausticOctaves;
  const fb3d = sharedWaterRayFallback();
  const mat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: upgradeWaterVertToGlsl3(threeAdapter().shaders.worldWaterVert),
    fragmentShader: buildWorldWaterFragmentShader(opts),
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
      uAshfoxRayIndirection3D: { value: fb3d },
      uAshfoxRayGeom3D: { value: fb3d },
      uAshfoxRayEmissive3D: { value: fb3d },
      uAshfoxRayOriginBrick: { value: new THREE.Vector3(0, 0, 0) },
      uAshfoxRayIndirSize: { value: new THREE.Vector3(1, 1, 1) },
      uAshfoxRayPoolBricks: { value: new THREE.Vector3(1, 1, 1) },
      uAshfoxRayReady: { value: 0 },
      uAshfoxRayMaxSteps: { value: 0 },
      uAshfoxRayMaxReach: { value: 0 },
      uAshfoxRaySkyBounce: { value: new THREE.Vector3(0.36, 0.42, 0.56) },
      uAshfoxRayGroundBounce: { value: new THREE.Vector3(0.22, 0.2, 0.18) },
      uTime: { value: 0 },
      uMotionSpeed: { value: d.flowSpeed },
      uFlowSpeed: { value: d.flowSpeed },
      uClarity: { value: d.clarity },
      uWaveHeight: { value: d.waveHeight },
      uRefraction: { value: d.refraction },
      uFoamStrength: { value: d.foamStrength },
      uFoamStyle: { value: FOAM_STYLE_CODE.contact },
      uFoamBandWidthM: { value: WORLD_WATER_TUNING.contactFoamDepthM },
      uFoamPersistenceS: { value: DEFAULT_FOAM_PERSISTENCE_S },
      uChoppiness: { value: DEFAULT_CHOPPINESS },
      uWaterCausticOctaves: { value: causticOctaves },
      uCausticsStrength: { value: d.causticsStrength },
      uGodRayStrength: { value: d.godRayStrength },
      uUnderwaterClarity: { value: d.underwaterClarity },
      uHasRippleMap: { value: ripple ? 1 : 0 },
      uRippleMap: { value: ripple },
      uHasEnvMap: { value: 0 },
      uEnvMap: { value: null },
      uEnvMapValidity: { value: 1 },
      uReflTemporalValid: { value: 1 },
      uHasSceneDepth: { value: DEPTH_SURFACE_NEUTRAL_DEFAULTS.hasSceneDepth ? 1 : 0 },
      uSceneColorMap: { value: null },
      uSceneDepthMap: { value: null },
      uHasExternalSsr: { value: DEPTH_SURFACE_NEUTRAL_DEFAULTS.hasExternalSsr ? 1 : 0 },
      uSsrColorMap: { value: null },
      uSsrWeight: { value: DEPTH_SURFACE_NEUTRAL_DEFAULTS.ssrWeight },
      uSceneProjection: { value: new THREE.Matrix4() },
      uSceneProjectionInverse: { value: new THREE.Matrix4() },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uIsUnderwater: { value: 0 },
      uHasDepth: { value: hasDepth ? 1 : 0 },
      uHasSkyAccess: { value: hasSkyAccess ? 1 : 0 },
      uHasSkyExposure: { value: hasSkyExposure ? 1 : 0 },
      ...createAerialUniforms(opts?.atmoTuning ?? WORLD_ATMO_TUNING),
      uSunDir: { value: new THREE.Vector3(0.45, 0.78, -0.42).normalize() },
      uSunColor: { value: new THREE.Color(1.0, 0.96, 0.88) },
      uSkyColor: { value: new THREE.Color('#5c93d4') },
      uHorizonColor: { value: new THREE.Color('#c6dff4') },
      uSkyIrradiance: { value: new THREE.Color('#91b9e4') },
      uDaylight: { value: 1 },
      uCloudCoverage: { value: (opts?.atmoTuning ?? WORLD_ATMO_TUNING).defaultCloudCoverage },
      uCloudDensity: { value: (opts?.atmoTuning ?? WORLD_ATMO_TUNING).defaultCloudDensity },
      uCloudContrast: { value: (opts?.atmoTuning ?? WORLD_ATMO_TUNING).defaultCloudContrast },
      ...buildWaterCloudUniforms(opts?.atmoTuning ?? WORLD_ATMO_TUNING),
      uRainIntensity: { value: 0 },
      uWetness: { value: 0 },
      uAshfoxRippleTime: { value: 0 },
      ...buildWaterOpticsUniforms(opts),
    },
  });
  applyWaterUniformConfig(mat.uniforms, cfg, opts?.resolved, opts?.worldFlowSpeed);
  applyWaterEnvMap(mat.uniforms, extractWaterMap(meshes, 'envMap'));
  let lastRenderer: THREE.WebGLRenderer | null = null;
  let lastRippleMap: THREE.Texture | null = null;
  mat.onBeforeRender = function (renderer, scene, camera, geometry, object, group) {
    THREE.Material.prototype.onBeforeRender.call(
      this,
      renderer,
      scene,
      camera,
      geometry,
      object,
      group,
    );
    const map = mat.uniforms.uRippleMap!.value as THREE.Texture | null;
    if (!map || (renderer === lastRenderer && map === lastRippleMap)) return;
    lastRenderer = renderer;
    lastRippleMap = map;
    const limit = cachedWaterAnisotropy(renderer);
    if (map.anisotropy !== limit) {
      map.anisotropy = limit;
      map.needsUpdate = true;
    }
  };
  mat.name = 'world_water';
  return mat;
}

/** A geometry-local shader signature; all variants share the base's live simulation uniforms. */
export function waterMaterialForGeometry(
  base: THREE.ShaderMaterial,
  variants: Map<string, THREE.ShaderMaterial>,
  mesh: THREE.Mesh,
  cascade: boolean,
): THREE.ShaderMaterial {
  const hasSky = Boolean(mesh.geometry?.getAttribute('_sky_edge'));
  const hasDepth = Boolean(mesh.geometry?.getAttribute('_water_depth'));
  const key = `${cascade ? 1 : 0}${hasSky ? 1 : 0}${hasDepth ? 1 : 0}`;
  let variant = variants.get(key);
  if (!variant) {
    variant = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: base.vertexShader,
      fragmentShader: base.fragmentShader,
      transparent: true,
      depthWrite: false,
      side: cascade ? THREE.FrontSide : THREE.DoubleSide,
      uniforms: {
        ...base.uniforms,
        uHasSkyExposure: { value: hasSky ? 1 : 0 },
        uHasSkyAccess: { value: hasSky ? 1 : 0 },
        uHasDepth: { value: hasDepth ? 1 : 0 },
      },
    });
    variant.onBeforeRender = base.onBeforeRender;
    variant.name = cascade ? 'world_water_cascade' : 'world_water';
    variants.set(key, variant);
  }
  return variant;
}
