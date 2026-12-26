import { createAerialUniforms } from './worldAtmo';
import * as THREE from 'three';
import { type AtmoTuningSpec, WORLD_ATMO_TUNING } from '../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import {
  WATER_BODY_KINDS,
  WORLD_WATER_DEFAULT_SETTINGS,
  WORLD_WATER_TUNING,
  type WaterFoamStyle,
  type WaterTuningSpec,
} from '../../spec/water';
import type { ResolvedWater } from '../../spec/waterWire';
import type { RegionalWater } from '../../spec/regionalIndex';
import { DEPTH_SURFACE_NEUTRAL_DEFAULTS } from '../../spec/depthSurface';
import { threeAdapter } from './adapter';
import { CLOUD_VOLUME_CONFIG } from './cloudVolume';
import ddaGlsl from '../adapters/v185/shaders/voxelDda.glsl';
import {
  createEmptyRay3DTex,
  syncRayTraceUniforms,
  type Phase2RayUniforms,
} from './temporalCamera/frame/contracts';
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

/** Bodies one water draw holds: a world has at most one of each kind. */
export const WATER_BODY_CAPACITY = WATER_BODY_KINDS.length;

/**
 * The values of the bodies, four to a vector; the shader reads those of the body a vertex names.
 */
const BODY_UNIFORMS = [
  'uBodyMotion', // motion clock, flow speed (m/s), ripple slope, refraction
  'uBodyFoam', // strength, style, band width (m), persistence (s)
  'uBodyLight', // clarity, caustics, god rays, underwater clarity
  'uBodyFoamColor', // rgb, roughness
  'uBodyAbsorb', // rgb, toksvig distance (m)
  'uBodyShoreAbsorb', // rgb, toksvig roughness gain
  'uBodyShallow', // rgb
] as const;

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

/** Every slot starts at the tuning, which stands for what a body does not state. */
function buildWaterBodyUniforms(opts?: WaterShaderOptions): Record<string, THREE.IUniform> {
  const water = opts?.waterTuning ?? WORLD_WATER_TUNING;
  const initial: Partial<Record<(typeof BODY_UNIFORMS)[number], THREE.Vector4>> = {
    uBodyFoamColor: new THREE.Vector4(...water.foamColor, water.roughness),
    uBodyAbsorb: new THREE.Vector4(...water.extinctionPerMeter, water.toksvigDistMeters),
    uBodyShoreAbsorb: new THREE.Vector4(...water.extinctionPerMeter, water.toksvigRoughnessGain),
    uBodyShallow: new THREE.Vector4(...water.shallowScatter),
  };
  return Object.fromEntries(
    BODY_UNIFORMS.map((name) => [
      name,
      {
        value: Array.from(
          { length: WATER_BODY_CAPACITY },
          () => initial[name]?.clone() ?? new THREE.Vector4(),
        ),
      },
    ]),
  );
}

function extractWaterEnvMap(meshes: Set<THREE.Mesh>): THREE.Texture | null {
  for (const mesh of meshes) {
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      const tex = (m as THREE.MeshStandardMaterial)?.envMap;
      if (tex) return tex;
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

/** Writes the values of one body into its slot. */
export function applyWaterUniformConfig(
  uniforms: Record<string, THREE.IUniform>,
  cfg?: AshfoxExportedWaterConfig,
  resolved?: RegionalWater,
  worldFlowSpeed?: number,
  slot = 0,
): void {
  const d = WORLD_WATER_DEFAULT_SETTINGS;
  const at = (name: (typeof BODY_UNIFORMS)[number]): THREE.Vector4 =>
    (uniforms[name]!.value as THREE.Vector4[])[slot]!;
  const speed = resolved?.waveClock ?? worldFlowSpeed ?? cfg?.flowSpeed ?? d.flowSpeed;
  const ripple = resolved?.rippleSlope ?? WORLD_WATER_TUNING.defaultRippleSlope;
  at('uBodyMotion').set(
    speed,
    resolved?.flowSpeedMps ?? WORLD_WATER_TUNING.defaultFlowSpeedMps,
    ripple,
    resolved?.refractionStrength ?? d.refraction,
  );
  at('uBodyFoam').set(
    resolved?.foamStrength ?? d.foamStrength,
    FOAM_STYLE_CODE[resolved?.foamStyle ?? 'contact'],
    resolved?.foamBandWidthM ?? WORLD_WATER_TUNING.contactFoamDepthM,
    resolved?.foamPersistenceS ?? DEFAULT_FOAM_PERSISTENCE_S,
  );
  at('uBodyLight').set(
    resolved?.clarity ?? d.clarity,
    resolved?.causticStrength ?? d.causticsStrength,
    resolved?.godRayStrength ?? cfg?.godRayStrength ?? d.godRayStrength,
    resolved?.underwaterClarity ?? cfg?.underwaterClarity ?? d.underwaterClarity,
  );
  const foam = at('uBodyFoamColor');
  const [r, g, b] = resolved?.foamColor ?? WORLD_WATER_TUNING.foamColor;
  foam.set(r, g, b, resolved?.ggxRoughness ?? foam.w);
  if (resolved) {
    at('uBodyAbsorb').set(...resolved.extinctionPerMeter, resolved.toksvigDistMeters);
    at('uBodyShoreAbsorb').set(...resolved.shoreExtinctionPerMeter, resolved.toksvigRoughnessGain);
    at('uBodyShallow').set(...resolved.scatterAlbedo, 0);
  }
  if (slot !== 0) return;
  // The G-buffer proxy of a water mesh takes these three from the material, not per vertex.
  uniforms.uMotionSpeed!.value = speed;
  uniforms.uRippleSlope!.value = ripple;
  uniforms.uWaveAmplitude!.value = resolved?.waveAmplitudeM ?? d.waveAmplitude;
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

const WATER_RAY_FALLBACKS = new WeakMap<THREE.IUniform, THREE.Data3DTexture>();

function buildWorldWaterFragmentShader(opts?: WaterShaderOptions): string {
  const water = opts?.waterTuning ?? WORLD_WATER_TUNING;
  const raw = `${threeAdapter().shaders.waterHeader(water)}${threeAdapter().shaders.worldWaterFrag}`;
  const glsl3 = raw
    .replace(/#include\s+<tonemapping_fragment>/g, () => THREE.ShaderChunk.tonemapping_fragment)
    .replace(/#include\s+<colorspace_fragment>/g, () => THREE.ShaderChunk.colorspace_fragment)
    .replace(/\bgl_FragColor\b/g, 'ashfoxWaterOutColor')
    .replace(
      '// @ashfox:hook waterReflectionMiss',
      `${WATER_REFLECTION_MISS_GLSL}\n// @ashfox:hook waterReflectionMiss`,
    );
  return `layout(location = 0) out highp vec4 ashfoxWaterOutColor;\n${glsl3}`;
}

/** Zero-alloc setter syncing resident 1 m voxel DDA ray uniforms onto a water material. */
export function applyWaterRayUniforms(
  uniforms: Record<string, THREE.IUniform>,
  ray?: Phase2RayUniforms,
): void {
  const ready = uniforms.uAshfoxRayReady;
  if (!ready) return;
  const fallback = WATER_RAY_FALLBACKS.get(ready);
  if (!fallback) return;
  syncRayTraceUniforms(uniforms, ray, fallback);
}

export function createAshfoxWaterMaterial(
  meshes: Set<THREE.Mesh>,
  cfg?: AshfoxExportedWaterConfig,
  opts?: WaterShaderOptions,
): THREE.ShaderMaterial {
  const hasDepth =
    opts?.hasDepth ?? [...meshes].every((m) => Boolean(m.geometry?.getAttribute('_water_depth')));
  const hasMotion = [...meshes].every((m) => Boolean(m.geometry?.getAttribute('_water_motion')));
  const hasSkyEdge = [...meshes].every((m) => Boolean(m.geometry?.getAttribute('_sky_edge')));
  const hasSkyAccess = opts?.hasSkyAccess ?? hasSkyEdge;
  const hasSkyExposure = opts?.hasSkyExposure ?? (meshes.size > 0 && hasSkyEdge);
  const d = WORLD_WATER_DEFAULT_SETTINGS;
  const qualitySpec: LookQualitySpec = LOOK_QUALITY_TIERS[opts?.quality ?? 'balanced'];
  const causticOctaves = qualitySpec.waterCausticOctaves;
  const fb3d = createEmptyRay3DTex();
  const mat = new THREE.ShaderMaterial({
    glslVersion: THREE.GLSL3,
    vertexShader: threeAdapter().shaders.worldWaterVert,
    fragmentShader: buildWorldWaterFragmentShader(opts),
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    defines: { ASHFOX_WATER_BODIES: WATER_BODY_CAPACITY },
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
      uWaveAmplitude: { value: d.waveAmplitude },
      uRippleSlope: { value: WORLD_WATER_TUNING.defaultRippleSlope },
      uWaterCausticOctaves: { value: causticOctaves },
      uHasEnvMap: { value: 0 },
      uEnvMap: { value: null },
      uEnvMapValidity: { value: 1 },
      uReflTemporalValid: { value: 1 },
      uHasSceneDepth: {
        value: DEPTH_SURFACE_NEUTRAL_DEFAULTS.hasSceneDepth ? 1 : 0,
      },
      uSceneColorMap: { value: null },
      uSceneDepthMap: { value: null },
      uHasExternalSsr: {
        value: DEPTH_SURFACE_NEUTRAL_DEFAULTS.hasExternalSsr ? 1 : 0,
      },
      uSsrColorMap: { value: null },
      uSsrWeight: { value: DEPTH_SURFACE_NEUTRAL_DEFAULTS.ssrWeight },
      uSceneProjection: { value: new THREE.Matrix4() },
      uSceneProjectionInverse: { value: new THREE.Matrix4() },
      uResolution: { value: new THREE.Vector2(1, 1) },
      uIsUnderwater: { value: 0 },
      uHasMotion: { value: hasMotion },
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
      uCloudCoverage: {
        value: (opts?.atmoTuning ?? WORLD_ATMO_TUNING).defaultCloudCoverage,
      },
      uCloudDensity: {
        value: (opts?.atmoTuning ?? WORLD_ATMO_TUNING).defaultCloudDensity,
      },
      uCloudContrast: {
        value: (opts?.atmoTuning ?? WORLD_ATMO_TUNING).defaultCloudContrast,
      },
      ...buildWaterCloudUniforms(opts?.atmoTuning ?? WORLD_ATMO_TUNING),
      uRainIntensity: { value: 0 },
      uWetness: { value: 0 },
      uAshfoxRippleTime: { value: 0 },
      uWaterSssTint: {
        value: new THREE.Vector3(...(opts?.waterTuning ?? WORLD_WATER_TUNING).sssTint),
      },
      ...buildWaterBodyUniforms(opts),
    },
  });
  const readyUniform = mat.uniforms.uAshfoxRayReady!;
  WATER_RAY_FALLBACKS.set(readyUniform, fb3d);
  const disposeFallback = (): void => {
    mat.removeEventListener('dispose', disposeFallback);
    WATER_RAY_FALLBACKS.delete(readyUniform);
    fb3d.dispose();
  };
  mat.addEventListener('dispose', disposeFallback);
  applyWaterUniformConfig(mat.uniforms, cfg, opts?.resolved, opts?.worldFlowSpeed);
  applyWaterEnvMap(mat.uniforms, extractWaterEnvMap(meshes));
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
  const hasMotion = Boolean(mesh.geometry?.getAttribute('_water_motion'));
  const key = `${cascade ? 1 : 0}${hasSky ? 1 : 0}${hasDepth ? 1 : 0}${hasMotion ? 1 : 0}`;
  let variant = variants.get(key);
  if (!variant) {
    variant = new THREE.ShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: base.vertexShader,
      fragmentShader: base.fragmentShader,
      transparent: true,
      depthWrite: false,
      side: cascade ? THREE.FrontSide : THREE.DoubleSide,
      defines: base.defines,
      uniforms: {
        ...base.uniforms,
        uHasSkyExposure: { value: hasSky ? 1 : 0 },
        uHasSkyAccess: { value: hasSky ? 1 : 0 },
        uHasMotion: { value: hasMotion },
        uHasDepth: { value: hasDepth ? 1 : 0 },
      },
    });
    variant.onBeforeRender = base.onBeforeRender;
    variant.name = cascade ? 'world_water_cascade' : 'world_water';
    variants.set(key, variant);
  }
  return variant;
}
