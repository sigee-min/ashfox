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
import { threeAdapter } from './adapter';
import type { AshfoxExportedWaterConfig } from './worldTypes';

const FOAM_STYLE_CODE: Readonly<Record<WaterFoamStyle, number>> = {
  none: 0,
  contact: 1,
  surf: 2,
  rapids: 3,
};
const DEFAULT_FOAM_PERSISTENCE_S = 1.8;
const DEFAULT_CHOPPINESS = 0.35;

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
    fresnelF0: resolved.fresnelF0,
    fresnelMax: resolved.fresnelMax,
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
    uWaterDeepCol: rgbUniform(water.deepScatter),
    uWaterAbsorbCoeff: rgbUniform(
      resolved ? resolved.extinctionPerMeter : water.extinctionPerMeter,
    ),
    uWaterShoreAbsorbCoeff: rgbUniform(
      resolved?.shoreExtinctionPerMeter ?? water.extinctionPerMeter,
    ),
    uWaterSssTint: rgbUniform(water.sssTint),
  };
}

export function extractWaterRippleMap(meshes: Set<THREE.Mesh>): THREE.Texture | null {
  for (const mesh of meshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const std = m as THREE.MeshStandardMaterial;
      if (std?.normalMap) return std.normalMap;
    }
  }
  return null;
}

function extractWaterEnvMap(meshes: Set<THREE.Mesh>): THREE.Texture | null {
  for (const mesh of meshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const std = m as THREE.MeshStandardMaterial;
      if (std?.envMap) return std.envMap;
    }
  }
  return null;
}

export function applyWaterEnvMap(
  uniforms: Record<string, THREE.IUniform>,
  envMap?: THREE.Texture | null,
): void {
  const isEquirect = Boolean(envMap && envMap.mapping === THREE.EquirectangularReflectionMapping);
  uniforms.uEnvMap!.value = isEquirect ? envMap : null;
  uniforms.uHasEnvMap!.value = isEquirect ? 1 : 0;
}

export function applyWaterUniformConfig(
  uniforms: Record<string, THREE.IUniform>,
  cfg?: AshfoxExportedWaterConfig,
  resolved?: ResolvedWater,
  worldFlowSpeed?: number,
): void {
  const d = WORLD_WATER_DEFAULT_SETTINGS;
  uniforms.uMotionSpeed!.value = worldFlowSpeed ?? cfg?.flowSpeed ?? d.flowSpeed;
  uniforms.uFlowSpeed!.value =
    (worldFlowSpeed ?? cfg?.flowSpeed ?? d.flowSpeed) * (resolved ? resolved.flowSpeedScale : 1);
  uniforms.uClarity!.value = resolved ? resolved.clarity : d.clarity;
  uniforms.uWaveHeight!.value = resolved ? resolved.waveScale : d.waveHeight;
  uniforms.uRefraction!.value = resolved ? resolved.refractionStrength : d.refraction;
  uniforms.uFoamStrength!.value = resolved ? resolved.foamStrength : d.foamStrength;
  uniforms.uFoamStyle!.value = resolved
    ? FOAM_STYLE_CODE[resolved.foamStyle]
    : FOAM_STYLE_CODE.contact;
  uniforms.uFoamBandWidthM!.value = resolved
    ? resolved.foamBandWidthM
    : WORLD_WATER_TUNING.contactFoamDepthM;
  uniforms.uFoamPersistenceS!.value = resolved
    ? resolved.foamPersistenceS
    : DEFAULT_FOAM_PERSISTENCE_S;
  uniforms.uChoppiness!.value = resolved ? resolved.choppiness : DEFAULT_CHOPPINESS;
  if (resolved) {
    (uniforms.uWaterAbsorbCoeff!.value as THREE.Vector3).set(
      resolved.extinctionPerMeter[0],
      resolved.extinctionPerMeter[1],
      resolved.extinctionPerMeter[2],
    );
    (uniforms.uWaterShoreAbsorbCoeff!.value as THREE.Vector3).fromArray(
      resolved.shoreExtinctionPerMeter,
    );
    (uniforms.uWaterShallowCol!.value as THREE.Vector3).set(
      resolved.scatterAlbedo[0],
      resolved.scatterAlbedo[1],
      resolved.scatterAlbedo[2],
    );
  }
  uniforms.uCausticsStrength!.value = resolved ? resolved.causticStrength : d.causticsStrength;
  uniforms.uGodRayStrength!.value =
    typeof resolved?.godRayStrength === 'number'
      ? resolved.godRayStrength
      : typeof cfg?.godRayStrength === 'number'
        ? cfg.godRayStrength
        : d.godRayStrength;
  uniforms.uUnderwaterClarity!.value =
    typeof resolved?.underwaterClarity === 'number'
      ? resolved.underwaterClarity
      : typeof cfg?.underwaterClarity === 'number'
        ? cfg.underwaterClarity
        : d.underwaterClarity;
}

function buildWorldWaterFragmentShader(opts?: WaterShaderOptions): string {
  const water = resolveWaterTuning(opts);
  return `${threeAdapter().shaders.waterHeader(water)}${threeAdapter().shaders.worldWaterFrag}`;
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
  const mat = new THREE.ShaderMaterial({
    vertexShader: threeAdapter().shaders.worldWaterVert,
    fragmentShader: buildWorldWaterFragmentShader(opts),
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: {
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
      uHasSceneDepth: { value: 0 },
      uSceneColorMap: { value: null },
      uSceneDepthMap: { value: null },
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
      uCloudCoverage: { value: 0.32 },
      uRainIntensity: { value: 0 },
      uWetness: { value: 0 },
      uAshfoxRippleTime: { value: 0 },
      ...buildWaterOpticsUniforms(opts),
    },
  });
  applyWaterUniformConfig(mat.uniforms, cfg, opts?.resolved, opts?.worldFlowSpeed);
  applyWaterEnvMap(mat.uniforms, extractWaterEnvMap(meshes));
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
    if (!map) return;
    const limit = Math.max(1, Math.min(8, renderer.capabilities.getMaxAnisotropy()));
    if (map.anisotropy !== limit) {
      map.anisotropy = limit;
      map.needsUpdate = true;
    }
  };
  mat.name = 'world_water';
  return mat;
}

export function createAshfoxWaterVariant(
  baseMat: THREE.ShaderMaterial,
  opts: {
    readonly cascade?: boolean;
    readonly hasSkyExposure: boolean;
    readonly hasSkyAccess: boolean;
    readonly hasDepth: boolean;
  },
): THREE.ShaderMaterial {
  const cascade = Boolean(opts.cascade);
  const mat = new THREE.ShaderMaterial({
    vertexShader: baseMat.vertexShader,
    fragmentShader: baseMat.fragmentShader,
    transparent: true,
    depthWrite: false,
    side: cascade ? THREE.FrontSide : THREE.DoubleSide,
    uniforms: {
      ...baseMat.uniforms,
      uHasSkyExposure: { value: opts.hasSkyExposure ? 1 : 0 },
      uHasSkyAccess: { value: opts.hasSkyAccess ? 1 : 0 },
      uHasDepth: { value: opts.hasDepth ? 1 : 0 },
    },
  });
  mat.onBeforeRender = baseMat.onBeforeRender;
  mat.name = cascade ? 'world_water_cascade' : 'world_water';
  return mat;
}

/** A geometry-local shader signature; all variants share the base's live simulation uniforms. */
export function waterMaterialForGeometry(
  base: THREE.ShaderMaterial,
  variants: Map<string, THREE.ShaderMaterial>,
  mesh: THREE.Mesh,
  cascade: boolean,
): THREE.ShaderMaterial {
  const hasSkyEdge = Boolean(mesh.geometry?.getAttribute('_sky_edge'));
  const hasSkyExposure = hasSkyEdge;
  const hasSkyAccess = hasSkyEdge;
  const hasDepth = Boolean(mesh.geometry?.getAttribute('_water_depth'));
  const key = [cascade, hasSkyExposure, hasSkyAccess, hasDepth].map(Number).join('');
  let variant = variants.get(key);
  if (!variant) {
    variant = createAshfoxWaterVariant(base, {
      cascade,
      hasSkyExposure,
      hasSkyAccess,
      hasDepth,
    });
    variants.set(key, variant);
  }
  return variant;
}
