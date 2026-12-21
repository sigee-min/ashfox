import * as THREE from 'three';
import { WORLD_ATMO_TUNING, type AtmoTuningSpec } from '../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_TUNING,
  WetnessController,
  type WetnessTuningSpec,
} from '../../spec/wetness';
import type { WorldAtmosphereWire } from '../../spec/worldManifest';
import {
  threeAdapter,
  withRenderState,
  type ThreeCsm,
  type ThreeSkyEnvironmentBaker,
} from './adapter';
import { getWorldLighting } from './worldLights';
import {
  createSunVisUniforms,
  getWorldSunVisibilityPass,
  SunVisibilityPass,
  syncSunVisUniformValues,
} from './sunVisibility/index';
import { SUN_VISIBILITY_TIERS } from '../../spec/sunVisibility/index';
import { WorldCascades } from './worldCascades';
import { refreshWorldTransform, resolveCameraWorldPosition, WorldFrameClock } from './worldFrame';
import {
  WORLD_SCENE_ENV_BASE,
  blendRainMistInto,
  clamp01,
  computeCsmSplits,
  computeGradeTint,
  computeWorldFogDensity,
  computeWorldStageParams,
  evalCloudSolarSlab,
  evalPhysicalSkyDiffuse,
  evalPhysicalSkyHorizonBasis,
  nightStormHorizonLuma,
  resolveWorldAtmoStage,
  type ResolvedLightSchedule,
  type ResolvedWorldAtmoStage,
} from './worldAtmoMath';
import type {
  AshfoxWetnessUniforms,
  AshfoxWorldAtmosphere,
  AshfoxWorldCameraSpawn,
  AshfoxWorldStateMeta,
  AshfoxWorldTimeStage,
} from './worldTypes';
import { syncWorldFloraSunDir } from './worldFlora';
import { createWorldMaterialStore } from './worldAtmoMaterials';
import { createWorldShoreStore } from './worldShore';
import { bindWorldRootPom } from './worldWaterPom';
import { findEntityWetExposureOwner } from './worldWetExposure';
import { collectRootMeshes } from './helpers';
import { createCloudVolumeUniforms, syncCloudVolumeUniforms } from './cloudVolume';
import { createLampHazeUniforms, syncLampHazeUniforms } from './lampHaze';
import { parseGlslSections } from './glslSections';

const SKY_LUT_WIDTH = 128;
const SKY_LUT_HEIGHT = 64;
const SKY_LUT_VERT = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';

const LUT_UNIFORMS = [
  'uniform vec3 uSunDir;',
  'uniform vec3 uSunColor;',
  'uniform vec3 uZenith;',
  'uniform vec3 uHorizon;',
  'uniform float uMieHalo;',
  'uniform float uAlpenglow;',
].join('\n');

const LUT_MAIN = `void main() {
  vec2 lutUv = gl_FragCoord.xy / vec2(${SKY_LUT_WIDTH}.0, ${SKY_LUT_HEIGHT}.0);
  float phi = (lutUv.x - 0.5) * 6.283185307179586;
  float theta = (lutUv.y - 0.5) * 3.141592653589793;
  float cosT = cos(theta);
  vec3 lutDir = normalize(vec3(cosT * cos(phi), sin(theta), cosT * sin(phi)));
  vec3 baked = ashfoxEvalPhysicalSky(lutDir, uSunDir, uSunColor, uZenith, uHorizon, uMieHalo, uAlpenglow);
  gl_FragColor = vec4(baked, 1.0);
}`;

function buildSkyLutFragmentShader(worldSkyFrag: string): string {
  const physical = parseGlslSections(worldSkyFrag).physical;
  if (!physical) throw new Error('worldSkyFrag is missing // @section physical');
  return `${LUT_UNIFORMS}\n${physical}\n${LUT_MAIN}\n`;
}

interface SkyBakeLease<T> {
  readonly value: T;
  release(): void;
}

type SkyUniformMap = THREE.ShaderMaterial['uniforms'];

const createSkyLutMaterial = (uniforms: SkyUniformMap): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    name: 'world_sky_lut_bake',
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
    uniforms,
    vertexShader: SKY_LUT_VERT,
    fragmentShader: buildSkyLutFragmentShader(threeAdapter().shaders.worldSkyFrag),
  });

const createSkyMaterial = (uniforms: SkyUniformMap): THREE.ShaderMaterial =>
  new THREE.ShaderMaterial({
    name: 'world_sky',
    side: THREE.BackSide,
    depthTest: true,
    depthWrite: false,
    depthFunc: THREE.LessEqualDepth,
    fog: false,
    uniforms,
    vertexShader: threeAdapter().shaders.worldSkyVert,
    fragmentShader: threeAdapter().shaders.worldSkyFrag,
  });

const createSkyUniformStubs = (uniforms: SkyUniformMap): SkyUniformMap => {
  const stubs: SkyUniformMap = {};
  for (const [k, u] of Object.entries(uniforms)) {
    const v = u.value;
    stubs[k] = { value: typeof v === 'object' && v && 'isTexture' in v ? null : v };
  }
  return stubs;
};

interface RendererSkyBakePool {
  refs: number;
  generation: number;
  disposed: boolean;
  lutMat: THREE.ShaderMaterial | null;
  envSkyMat: THREE.ShaderMaterial | null;
  skyMat: THREE.ShaderMaterial | null;
  envBaker: ThreeSkyEnvironmentBaker | null;
  readonly canvas: HTMLCanvasElement | undefined;
  readonly onContextLost: () => void;
}

/** Strictly live-runtime-owned pools, deleted immediately on last runtime.dispose(). */
const LIVE_SKY_BAKE_POOLS = new WeakMap<THREE.WebGLRenderer, RendererSkyBakePool>();

function disposeSkyBakePoolIdle(pool: RendererSkyBakePool): void {
  pool.lutMat?.dispose();
  pool.lutMat = null;
  pool.envSkyMat?.dispose();
  pool.envSkyMat = null;
  pool.skyMat?.dispose();
  pool.skyMat = null;
  pool.envBaker?.dispose();
  pool.envBaker = null;
}

/** Registers a live runtime as an owner of renderer-scoped sky program slots. */
export function registerSkyBakeOwner(renderer?: THREE.WebGLRenderer): () => void {
  if (!renderer) return () => {};
  let pool = LIVE_SKY_BAKE_POOLS.get(renderer);
  if (!pool) {
    const next: RendererSkyBakePool = {
      refs: 0,
      generation: 0,
      disposed: false,
      lutMat: null,
      envSkyMat: null,
      skyMat: null,
      envBaker: null,
      canvas: renderer.domElement,
      onContextLost: () => {
        next.generation += 1;
        disposeSkyBakePoolIdle(next);
      },
    };
    next.canvas?.addEventListener('webglcontextlost', next.onContextLost);
    pool = next;
    LIVE_SKY_BAKE_POOLS.set(renderer, pool);
  }
  const owned = pool;
  owned.refs += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    owned.refs -= 1;
    if (owned.refs > 0) return;
    owned.disposed = true;
    owned.canvas?.removeEventListener('webglcontextlost', owned.onContextLost);
    disposeSkyBakePoolIdle(owned);
    if (LIVE_SKY_BAKE_POOLS.get(renderer) === owned) LIVE_SKY_BAKE_POOLS.delete(renderer);
  };
}

const getSkyBakeGeneration = (renderer?: THREE.WebGLRenderer): number =>
  renderer ? (LIVE_SKY_BAKE_POOLS.get(renderer)?.generation ?? 0) : 0;

function anchorSkyProgram(
  renderer: THREE.WebGLRenderer,
  slot: 'lutMat' | 'envSkyMat' | 'skyMat',
  geometry: THREE.BufferGeometry,
  uniforms: SkyUniformMap,
  create: (u: SkyUniformMap) => THREE.ShaderMaterial,
  targetScene: THREE.Scene,
  camera: THREE.Camera,
): void {
  const pool = LIVE_SKY_BAKE_POOLS.get(renderer);
  if (!pool || pool.disposed || pool[slot]) return;
  const anchor = create(createSkyUniformStubs(uniforms));
  const mesh = new THREE.Mesh(geometry, anchor);
  mesh.frustumCulled = false;
  renderer.compile(mesh, camera, targetScene);
  pool[slot] = anchor;
}

function anchorEnvSkyProgram(
  renderer: THREE.WebGLRenderer,
  envRT: THREE.WebGLRenderTarget | null,
  geometry: THREE.BufferGeometry,
  uniforms: SkyUniformMap,
  envScene: THREE.Scene,
): void {
  if (!envRT) return;
  const prevRT = renderer.getRenderTarget();
  renderer.setRenderTarget(envRT);
  try {
    anchorSkyProgram(
      renderer,
      'envSkyMat',
      geometry,
      uniforms,
      createSkyMaterial,
      envScene,
      new THREE.PerspectiveCamera(),
    );
  } finally {
    renderer.setRenderTarget(prevRT);
  }
}

function bakeEnvSceneWithPool(
  renderer: THREE.WebGLRenderer,
  geometry: THREE.BufferGeometry,
  skyMat: THREE.ShaderMaterial,
  skyRadius: number,
  skyU: Parameters<typeof withDrySkyBakeUniforms>[0],
  skyBounceColor: THREE.Color,
  groundBounceColor: THREE.Color,
): THREE.WebGLRenderTarget {
  const envScene = new THREE.Scene();
  const envSky = new THREE.Mesh(geometry, skyMat);
  envSky.scale.setScalar(10 / skyRadius);
  envScene.add(envSky);
  // Keep weather haze reset during PMREM baking while sky cloud distance transmittance
  // uses the authored dry atmospheric density rather than the ground-level rain curtain.
  const runBake = () => {
    const lease = acquireSkyEnvBaker(renderer);
    try {
      return lease.value.bake(envScene);
    } finally {
      lease.release();
    }
  };
  const envRT = withDrySkyBakeUniforms(skyU, skyBounceColor, groundBounceColor, runBake);
  anchorEnvSkyProgram(renderer, envRT, geometry, skyMat.uniforms, envScene);
  return envRT;
}

function anchorMainSkyProgram(
  renderer: THREE.WebGLRenderer | undefined,
  camera: THREE.Camera | null,
  geometry: THREE.BufferGeometry,
  uniforms: SkyUniformMap,
  scene: THREE.Scene,
): null {
  if (renderer && camera) {
    anchorSkyProgram(renderer, 'skyMat', geometry, uniforms, createSkyMaterial, scene, camera);
  }
  return null;
}

const bindSkyMainCamTracker = (
  sky: THREE.Mesh,
  scene: THREE.Scene,
  setCam: (cam: THREE.Camera) => void,
): void => {
  sky.onAfterRender = (r, s, c) => {
    if (s === scene && r.getRenderTarget() === null) setCam(c);
  };
};

function acquireSkyEnvBaker(renderer: THREE.WebGLRenderer): SkyBakeLease<ThreeSkyEnvironmentBaker> {
  const pool = LIVE_SKY_BAKE_POOLS.get(renderer);
  const gen = pool?.generation ?? 0;
  let baker: ThreeSkyEnvironmentBaker;
  if (pool && !pool.disposed && pool.envBaker) {
    baker = pool.envBaker;
    pool.envBaker = null;
  } else {
    baker = threeAdapter().materialHooks.createSkyEnvironmentBaker(renderer);
  }
  let released = false;
  return {
    value: baker,
    release(): void {
      if (released) return;
      released = true;
      if (pool && !pool.disposed && pool.generation === gen && !pool.envBaker) {
        pool.envBaker = baker;
      } else {
        baker.dispose();
      }
    },
  };
}

const isEnvBakeStale = (
  renderer: THREE.WebGLRenderer | undefined,
  envContextDirty: boolean,
  envRT: THREE.WebGLRenderTarget | null,
  envBakerGen: number,
): boolean =>
  Boolean(
    renderer && (envContextDirty || (envRT && envBakerGen !== getSkyBakeGeneration(renderer))),
  );

const restoreSkyIfNeeded = (
  renderer: THREE.WebGLRenderer,
  skyLut: {
    readonly needsRestore: boolean;
    ensureBaked(r: THREE.WebGLRenderer, force?: boolean): void;
  },
  envStale: boolean,
  hasEnv: boolean,
  bakeEnv: (force?: boolean) => void,
  bindEnv: () => void,
): void => {
  const lutStale = skyLut.needsRestore;
  if (lutStale) skyLut.ensureBaked(renderer, true);
  if (envStale || (lutStale && !hasEnv)) {
    bakeEnv(true);
    bindEnv();
  }
};

const canReuseEnvBake = (
  force: boolean,
  sameGen: boolean,
  sameKey: boolean,
  rt: THREE.WebGLRenderTarget | null,
): boolean => !force && sameGen && sameKey && Boolean(rt);

interface SkyLutUniformSource {
  readonly uSunDir: { value: THREE.Vector3 };
  readonly uSunColor: { value: THREE.Color };
  readonly uZenith: { value: THREE.Color };
  readonly uHorizon: { value: THREE.Color };
  readonly uMieHalo: { value: number };
  readonly uAlpenglow: { value: number };
  readonly uSkyLut: { value: THREE.Texture | null };
  readonly uHasSkyLut: { value: number };
}

function skyLutOpticalKey(u: SkyLutUniformSource): string {
  const s = u.uSunDir.value;
  const sc = u.uSunColor.value;
  const z = u.uZenith.value;
  const h = u.uHorizon.value;
  return `${s.x},${s.y},${s.z}|${sc.r},${sc.g},${sc.b}|${z.r},${z.g},${z.b}|${h.r},${h.g},${h.b}|${u.uMieHalo.value}|${u.uAlpenglow.value}`;
}

/** Reusable 128x64 equirectangular physical-sky scattering LUT; re-bakes only on input/stage change or context restore. */
function createWorldSkyLut(skyU: SkyLutUniformSource, onRestored?: () => void) {
  let target: THREE.WebGLRenderTarget | null = null;
  let lutScene: THREE.Scene | null = null;
  let lutCam: THREE.OrthographicCamera | null = null;
  let geo: THREE.PlaneGeometry | null = null;
  let lutMat: THREE.ShaderMaterial | null = null;
  let boundRenderer: THREE.WebGLRenderer | null = null;
  let boundGen = 0;
  let lastKey: string | null = null;
  let contextDirty = false;
  const onContextRestored = (): void => {
    contextDirty = true;
    lastKey = null;
    onRestored?.();
  };
  const detachRenderer = (): void => {
    boundRenderer?.domElement?.removeEventListener('webglcontextrestored', onContextRestored);
    boundRenderer = null;
    lutMat?.dispose();
    lutMat = null;
    target?.dispose();
    target = null;
    lutScene = null;
    lutCam = null;
    geo?.dispose();
    geo = null;
    lastKey = null;
  };
  const ensureResources = (renderer: THREE.WebGLRenderer): void => {
    const gen = getSkyBakeGeneration(renderer);
    if (boundRenderer !== renderer || boundGen !== gen) {
      detachRenderer();
      boundRenderer = renderer;
      boundGen = gen;
      renderer.domElement?.addEventListener('webglcontextrestored', onContextRestored);
    }
    if (target && lutScene && lutCam && lutMat && geo) return;
    target = new THREE.WebGLRenderTarget(SKY_LUT_WIDTH, SKY_LUT_HEIGHT, {
      type: THREE.HalfFloatType,
      format: THREE.RGBAFormat,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.RepeatWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
      depthBuffer: false,
      stencilBuffer: false,
      generateMipmaps: false,
      colorSpace: THREE.LinearSRGBColorSpace,
    });
    target.texture.name = 'ashfoxWorldSkyLut';
    geo = new THREE.PlaneGeometry(2, 2);
    lutMat = createSkyLutMaterial({
      uSunDir: skyU.uSunDir,
      uSunColor: skyU.uSunColor,
      uZenith: skyU.uZenith,
      uHorizon: skyU.uHorizon,
      uMieHalo: skyU.uMieHalo,
      uAlpenglow: skyU.uAlpenglow,
    });
    const quad = new THREE.Mesh(geo, lutMat);
    quad.frustumCulled = false;
    lutScene = new THREE.Scene();
    lutScene.add(quad);
    lutCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  };
  const bake = (renderer: THREE.WebGLRenderer, force = false): void => {
    const key = skyLutOpticalKey(skyU);
    const gen = getSkyBakeGeneration(renderer);
    if (
      !force &&
      !contextDirty &&
      boundRenderer === renderer &&
      boundGen === gen &&
      lastKey === key &&
      target
    ) {
      skyU.uSkyLut.value = target.texture;
      skyU.uHasSkyLut.value = 1;
      return;
    }
    ensureResources(renderer);
    withRenderState(renderer, () => {
      renderer.autoClear = false;
      renderer.setRenderTarget(target);
      renderer.render(lutScene!, lutCam!);
      lastKey = key;
      contextDirty = false;
      skyU.uSkyLut.value = target!.texture;
      skyU.uHasSkyLut.value = 1;
      anchorSkyProgram(
        renderer,
        'lutMat',
        geo!,
        lutMat!.uniforms,
        createSkyLutMaterial,
        lutScene!,
        lutCam!,
      );
    });
  };
  return {
    get texture(): THREE.Texture | null {
      return target?.texture ?? null;
    },
    get needsRestore(): boolean {
      return (
        contextDirty || (boundRenderer !== null && getSkyBakeGeneration(boundRenderer) !== boundGen)
      );
    },
    ensureBaked: (renderer: THREE.WebGLRenderer, force = false): void => bake(renderer, force),
    invalidate: (): void => {
      lastKey = null;
    },
    dispose(): void {
      detachRenderer();
      skyU.uSkyLut.value = null;
      skyU.uHasSkyLut.value = 0;
      contextDirty = false;
    },
  };
}

class CanopyVisibilityOwner {
  private readonly byRoot = new Map<THREE.Object3D, Map<THREE.Mesh, boolean>>();
  private suppressed = false;

  private restore(entries: ReadonlyMap<THREE.Mesh, boolean> | undefined): void {
    if (!this.suppressed || !entries) return;
    for (const [mesh, visible] of entries) mesh.visible = visible;
  }

  sync(root: THREE.Object3D, meshes: readonly THREE.Mesh[]): void {
    const prev = this.byRoot.get(root);
    if (!meshes.length) {
      this.restore(prev);
      this.byRoot.delete(root);
      return;
    }
    const next = new Map<THREE.Mesh, boolean>();
    for (const mesh of meshes) {
      if (next.has(mesh)) continue;
      next.set(mesh, prev?.get(mesh) ?? mesh.visible);
      if (this.suppressed) mesh.visible = false;
    }
    if (prev && this.suppressed) {
      for (const [mesh, visible] of prev) {
        if (!next.has(mesh)) mesh.visible = visible;
      }
    }
    this.byRoot.set(root, next);
  }

  setSuppressed(next: boolean): void {
    if (this.suppressed === next) return;
    this.suppressed = next;
    for (const entries of this.byRoot.values()) {
      for (const [mesh, visible] of entries) mesh.visible = next ? false : visible;
    }
  }

  release(root: THREE.Object3D): void {
    this.restore(this.byRoot.get(root));
    this.byRoot.delete(root);
  }

  clear(): void {
    for (const entries of this.byRoot.values()) this.restore(entries);
    this.byRoot.clear();
    this.suppressed = false;
  }
}

function isDedicatedCanopyMesh(mesh: THREE.Mesh): boolean {
  for (let cur: THREE.Object3D | null = mesh; cur; cur = cur.parent) {
    if ((cur.userData as { ashfoxRole?: unknown } | undefined)?.ashfoxRole === 'canopy_mist') {
      return true;
    }
  }
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  return mats.some((m) => m && m.name === 'world_canopy');
}

function bindCanopyMesh(mesh: THREE.Mesh): boolean {
  if (!isDedicatedCanopyMesh(mesh)) return false;
  mesh.castShadow = false;
  mesh.receiveShadow = false;
  const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
  for (const mat of mats) {
    if (!mat) continue;
    mat.transparent = true;
    mat.depthWrite = false;
    mat.side = THREE.DoubleSide;
  }
  return true;
}

const scaleColor = (c: THREE.Color, v: THREE.Vector3): THREE.Color =>
  c.setRGB(c.r * v.x, c.g * v.y, c.b * v.z);
const setSrgbBytes = (c: THREE.Color, rgb: readonly [number, number, number]): THREE.Color =>
  c.setRGB(rgb[0] / 255, rgb[1] / 255, rgb[2] / 255, THREE.SRGBColorSpace);

const SKY_ZENITH_SCALE = 0.94;
const SKY_GROUND_SCALE = 0.42;
// CIE D-series ~14000 K luminance-normalized Rayleigh skylight chromaticity (linear sRGB).
const RAYLEIGH_SKY_CHROMATICITY = new THREE.Color(0.7333, 1.0104, 1.6819);
const CSM_LIGHT_FAR = 900;
const CSM_LIGHT_MARGIN = 120;
const CSM_SHADOW_BIAS = -0.00035;
const CSM_SHADOW_NORMAL_BIAS = 0.045;
const CSM_SHADOW_RADIUS = 2.0;
const BLOCK_LIGHT_BOUNCE_GAIN = 0.85;
const NIGHT_WATER_SKY_SCALE = 0.11;
const NIGHT_FOG_SCALE = 0.032;
const DAY_AMBIENT_CHROMATICITY_MIX = 0.55;

const colorLuma = (c: THREE.Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
const normalizeByLuma = (c: THREE.Color, weight = 1): THREE.Color => {
  if (weight <= 0) return c;
  const l = colorLuma(c);
  return l > 1e-4 ? c.multiplyScalar(1 + (1 / l - 1) * weight) : c;
};
const applyAmbientChromaticity = (
  target: THREE.Color,
  ambientRgb: readonly [number, number, number],
  defaultAmbientRgb: readonly [number, number, number],
  weight: number,
): THREE.Color => {
  if (weight <= 0) return target;
  const [ar, ag, ab] = ambientRgb;
  const [dr, dg, db] = defaultAmbientRgb;
  const ambL = 0.2126 * ar + 0.7152 * ag + 0.0722 * ab;
  const defL = 0.2126 * dr + 0.7152 * dg + 0.0722 * db;
  if (!(ambL > 1e-4) || !(defL > 1e-4)) return target;
  const scale = (a: number, d: number): number =>
    1 + (Math.max(0, a / ambL) / Math.max(d / defL, 1e-4) - 1) * weight;
  return target.setRGB(
    target.r * scale(ar, dr),
    target.g * scale(ag, dg),
    target.b * scale(ab, db),
  );
};

function scaleAerialForDaylight(
  aerial: AshfoxAerialUniforms,
  gradeHorizon: THREE.Vector3,
  gradeMie: THREE.Vector3,
  gradeWarm: THREE.Vector3,
  gradeMieMix: number,
): void {
  aerial.uAerialHorizonBase.value.multiply(gradeHorizon);
  aerial.uAerialHorizonRayleigh.value.multiply(gradeHorizon);
  aerial.uAerialUpperRayleigh.value.multiply(gradeHorizon);
  gradeMie.copy(gradeHorizon).lerp(gradeWarm, gradeMieMix);
  aerial.uAerialHorizonMie.value.multiply(gradeMie);
}

function scaleWaterSky(
  waterSky: THREE.Color,
  waterHorizon: THREE.Color,
  skyIrradiance: THREE.Color,
  skyU: {
    readonly uZenith: { value: THREE.Color };
    readonly uHorizon: { value: THREE.Color };
    readonly uGradeCool: { value: THREE.Vector3 };
  },
  horizonDaylight: number,
): void {
  const wScale = NIGHT_WATER_SKY_SCALE + (1 - NIGHT_WATER_SKY_SCALE) * horizonDaylight;
  scaleColor(waterSky.copy(skyU.uZenith.value), skyU.uGradeCool.value).multiplyScalar(wScale);
  scaleColor(waterHorizon.copy(skyU.uHorizon.value), skyU.uGradeCool.value).multiplyScalar(wScale);
  skyIrradiance.copy(waterHorizon).lerp(waterSky, 0.5);
}

export interface AshfoxAerialUniforms {
  readonly uAerialHorizonBase: { value: THREE.Vector3 };
  readonly uAerialHorizonRayleigh: { value: THREE.Vector3 };
  readonly uAerialHorizonMie: { value: THREE.Vector3 };
  readonly uAerialUpperRayleigh: { value: THREE.Vector3 };
  readonly uAerialSunDir: { value: THREE.Vector3 };
  readonly uAerialFogDensity: { value: number };
  readonly uAerialHeightFalloff: { value: number };
  readonly uAerialRefY: { value: number };
  readonly uAerialMistAltitude: { value: number };
  readonly uAerialMistDensity: { value: number };
  readonly uCameraSubterraneanFactor: { value: number };
  readonly uAshfoxUnderwater: { value: number };
  readonly uAshfoxUnderwaterDensity: { value: number };
  readonly uAshfoxUnderwaterTint: { value: THREE.Vector3 };
}

interface AshfoxLightBakeUniforms {
  readonly uAshfoxBlockLightColor: { value: THREE.Color };
  readonly uAshfoxBlockLightGain: { value: number };
  readonly uAshfoxStageLightScale: { value: number };
}

function syncAerialHorizonBasis(
  a: AshfoxAerialUniforms,
  sunY: number,
  sun: THREE.Color,
  zen: THREE.Color,
  hor: THREE.Color,
  mie: number,
  alp: number,
): void {
  const b = evalPhysicalSkyHorizonBasis(
    sunY,
    [sun.r, sun.g, sun.b],
    [zen.r, zen.g, zen.b],
    [hor.r, hor.g, hor.b],
    mie,
    alp,
  );
  a.uAerialHorizonBase.value.set(...b[0]);
  a.uAerialHorizonRayleigh.value.set(...b[1]);
  a.uAerialHorizonMie.value.set(...b[2]);
  a.uAerialUpperRayleigh.value.set(...b[3]);
}

const uVal = <T>(value: T): { value: T } => ({ value });

export function createAerialUniforms(t: AtmoTuningSpec): AshfoxAerialUniforms {
  const sunDir = new THREE.Vector3(0.45, 0.78, -0.42).normalize();
  const a: AshfoxAerialUniforms = {
    uAerialHorizonBase: uVal(new THREE.Vector3()),
    uAerialHorizonRayleigh: uVal(new THREE.Vector3()),
    uAerialHorizonMie: uVal(new THREE.Vector3()),
    uAerialUpperRayleigh: uVal(new THREE.Vector3()),
    uAerialSunDir: uVal(sunDir),
    uAerialFogDensity: uVal(t.fallbackFogDensity),
    uAerialHeightFalloff: uVal(t.defaultFogHeightFalloff),
    uAerialRefY: uVal(0),
    uAerialMistAltitude: uVal(0),
    uAerialMistDensity: uVal(0),
    uCameraSubterraneanFactor: uVal(0),
    uAshfoxUnderwater: uVal(0),
    uAshfoxUnderwaterDensity: uVal(0),
    uAshfoxUnderwaterTint: uVal(new THREE.Vector3(...WORLD_WATER_TUNING.underwaterTint)),
  };
  syncAerialHorizonBasis(
    a,
    sunDir.y,
    new THREE.Color(1, 0.96, 0.88),
    new THREE.Color(t.fallbackSkyColor),
    new THREE.Color(t.fallbackHorizonColor),
    t.defaultMieHalo,
    t.defaultAlpenglow,
  );
  return a;
}

function syncWetnessUniforms(wu: AshfoxWetnessUniforms, ctrl: WetnessController): void {
  const st = ctrl.getState();
  wu.uAshfoxSnowIntensity.value = ctrl.getSnowIntensity();
  wu.uAshfoxRainIntensity.value = st.rainIntensity;
  wu.uAshfoxSurfaceWetness.value = st.surfaceWetness;
  wu.uAshfoxPuddleCoverage.value = st.puddleCoverage;
  wu.uAshfoxRippleTime.value = ctrl.getRippleTime();
  wu.uAshfoxWetRipple.value.y = ctrl.getRippleRate();
}

/** Independent stills use the same shadow bounds as a newly constructed CSM. */
function setStillCamera(csm: ThreeCsm, camera: THREE.Camera, lastProjection: THREE.Matrix4): void {
  const projectionChanged = !lastProjection.equals(camera.projectionMatrix);
  csm.camera = camera;
  if (!projectionChanged) return;
  // Three's CSM constructs its frusta before fade is enabled. Match that initial capture
  // footprint while updating the already-bound shaders with the new projection uniforms.
  const fade = csm.fade;
  csm.fade = false;
  csm.updateFrustums();
  const bounds = csm.lights.map(({ shadow: { camera: c } }) => [c.left, c.right, c.top, c.bottom]);
  csm.fade = fade;
  csm.updateFrustums();
  csm.lights.forEach(({ shadow: { camera: c } }, i) => {
    [c.left, c.right, c.top, c.bottom] = bounds[i]!;
    c.updateProjectionMatrix();
  });
  lastProjection.copy(camera.projectionMatrix);
}

const readHostState = (r: THREE.WebGLRenderer) => ({
  exposure: r.toneMappingExposure,
  clearColor: r.getClearColor(new THREE.Color()),
  clearAlpha: r.getClearAlpha(),
});

const restoreHostState = (r: THREE.WebGLRenderer, s: ReturnType<typeof readHostState>): void => {
  r.toneMappingExposure = s.exposure;
  r.setClearColor(s.clearColor, s.clearAlpha);
};

const envBakeKey = (
  uniforms: Record<string, { value: unknown }>,
  skyBounce: THREE.Color,
  groundBounce: THREE.Color,
): string =>
  JSON.stringify([
    ...Object.entries(uniforms)
      .filter(
        ([name]) =>
          name !== 'uTime' &&
          name !== 'uRainHaze' &&
          name !== 'uSkyLut' &&
          name !== 'uHasSkyLut' &&
          name !== 'uCloudCamPos' &&
          name !== 'uCloudWindSpeed' &&
          name !== 'uAerialFogDensity' &&
          name !== 'uAerialHeightFalloff' &&
          name !== 'uAerialRefY' &&
          name !== 'uSkyDiffuse' &&
          name !== 'uCloudSunLo' &&
          name !== 'uCloudSunMid' &&
          name !== 'uCloudSunHi' &&
          name !== 'uCloudSunVis',
      )
      .map(([name, { value }]) => [
        name,
        value instanceof THREE.Color || value instanceof THREE.Vector3 ? value.toArray() : value,
      ]),
    ['skyBounce', skyBounce.toArray()],
    ['groundBounce', groundBounce.toArray()],
  ]);

interface SkyFrameState {
  readonly sky: THREE.Mesh;
  readonly cam: THREE.Vector3;
  readonly local: THREE.Vector3;
  readonly inv: THREE.Matrix4;
  readonly cloudVol: ReturnType<typeof createCloudVolumeUniforms>;
  readonly lampHaze: ReturnType<typeof createLampHazeUniforms>;
  readonly aerial: AshfoxAerialUniforms;
}

const createSkyFrame = (
  sky: THREE.Mesh,
  cloudVol: ReturnType<typeof createCloudVolumeUniforms>,
  lampHaze: ReturnType<typeof createLampHazeUniforms>,
  aerial: AshfoxAerialUniforms,
): SkyFrameState => ({
  sky,
  cam: new THREE.Vector3(),
  local: new THREE.Vector3(),
  inv: new THREE.Matrix4(),
  cloudVol,
  lampHaze,
  aerial,
});

const applySkyFrameUniforms = (
  f: SkyFrameState,
  rain: number,
  daylight: number,
  horizon: THREE.Color,
): void => {
  const skyParent = f.sky.parent;
  if (skyParent) {
    refreshWorldTransform(skyParent);
    f.local.copy(f.cam).applyMatrix4(f.inv.copy(skyParent.matrixWorld).invert());
  } else {
    f.local.copy(f.cam);
  }
  if (!f.sky.position.equals(f.local)) f.sky.position.copy(f.local);
  syncCloudVolumeUniforms(f.cloudVol, f.cam, rain);
  syncLampHazeUniforms(
    f.lampHaze,
    f.aerial.uAerialFogDensity.value,
    f.aerial.uAerialMistDensity.value,
    rain,
    daylight,
    horizon,
  );
};

const updateStageHemiAndSun = (
  hemi: THREE.HemisphereLight,
  sunColor: THREE.Color,
  skyZenith: THREE.Color,
  skyHaze: THREE.Color,
  skyBounceColor: THREE.Color,
  groundBounceColor: THREE.Color,
  neutralFill: THREE.Color,
  nightSkyFill: THREE.Color,
  nightBounceFill: THREE.Color,
  fillColor: THREE.Color,
  resolved: ResolvedWorldAtmoStage,
  p: ReturnType<typeof computeWorldStageParams>,
  tuning: AtmoTuningSpec,
): void => {
  normalizeByLuma(sunColor, p.sun.daylight);
  const noonRayleighWeight =
    resolved.stage === 'noon' ? p.sun.daylight * (1 - p.rainHaze * 0.85) * 0.72 : 0;
  hemi.color
    .copy(skyZenith)
    .lerp(skyBounceColor, tuning.hemiSkyBounceMix)
    .lerp(RAYLEIGH_SKY_CHROMATICITY, noonRayleighWeight);
  applyAmbientChromaticity(
    hemi.color,
    resolved.ambientRgb,
    tuning.fallbackAmbientRgb,
    p.sun.daylight * (1 - p.rainHaze) * DAY_AMBIENT_CHROMATICITY_MIX,
  );
  hemi.color
    .lerp(
      fillColor.setRGB(...resolved.ambientRgb),
      p.sun.daylight * p.rainHaze * DAY_AMBIENT_CHROMATICITY_MIX,
    )
    .lerp(nightSkyFill, p.nightness * tuning.nightHemiSkyMix);
  normalizeByLuma(hemi.color, p.sun.daylight);
  hemi.groundColor
    .copy(groundBounceColor)
    .lerp(fillColor.copy(skyHaze).multiplyScalar(SKY_GROUND_SCALE), tuning.hemiGroundFogMix)
    .lerp(
      fillColor.set(tuning.hemiGroundWarmHex).lerp(neutralFill, tuning.hemiGroundWarmWhiteMix),
      p.sun.daylight * tuning.hemiGroundDayMix,
    )
    .lerp(nightBounceFill, p.nightness * tuning.nightHemiBounceMix);
  hemi.intensity = p.hemiIntensity;
};

const syncRainMistAerial = (
  aerial: AshfoxAerialUniforms,
  rainHaze: number,
  horizonDaylight: number,
): void => {
  if (rainHaze <= 0) return;
  const mistMix = rainHaze * (0.48 + 0.34 * (1 - horizonDaylight));
  const nightFloor = nightStormHorizonLuma(rainHaze, horizonDaylight);
  const minLuma = nightFloor + 0.3 * horizonDaylight;
  blendRainMistInto(aerial.uAerialHorizonBase.value, mistMix, minLuma, true, horizonDaylight);
  blendRainMistInto(aerial.uAerialHorizonRayleigh.value, mistMix, 0, false, horizonDaylight);
  blendRainMistInto(aerial.uAerialUpperRayleigh.value, mistMix, 0, false, horizonDaylight);
};

const syncFogAndClear = (
  fog: THREE.FogExp2 | null,
  haze: THREE.Color,
  gradeHorizon: THREE.Vector3,
  gradeMie: THREE.Vector3,
  fogDensity: number,
  horizonDaylight: number,
  rainHaze: number,
): THREE.FogExp2 => {
  const fogMul = NIGHT_FOG_SCALE + (1 - NIGHT_FOG_SCALE) * horizonDaylight;
  gradeMie.set(
    haze.r * gradeHorizon.x * fogMul,
    haze.g * gradeHorizon.y * fogMul,
    haze.b * gradeHorizon.z * fogMul,
  );
  if (rainHaze > 0) {
    const nightFloor = nightStormHorizonLuma(rainHaze, horizonDaylight);
    blendRainMistInto(
      gradeMie,
      rainHaze * (0.48 + 0.34 * (1 - horizonDaylight)),
      nightFloor + 0.3 * horizonDaylight,
      true,
      horizonDaylight,
    );
  }
  if (fog) {
    fog.color.setRGB(gradeMie.x, gradeMie.y, gradeMie.z);
    fog.density = fogDensity;
    return fog;
  }
  return new THREE.FogExp2(new THREE.Color(gradeMie.x, gradeMie.y, gradeMie.z), fogDensity);
};

const resolveDryFogDensity = (
  resolved: ResolvedWorldAtmoStage,
  metaProfile: boolean | undefined,
): number =>
  computeWorldFogDensity(0, resolved.fogDensity, 1) *
  (!metaProfile ? 1 : resolved.stage === 'night' ? 1.18 : 1.08);

interface SkyPrecomputedUniforms {
  readonly uSunDir: { value: THREE.Vector3 };
  readonly uSunColor: { value: THREE.Color };
  readonly uZenith: { value: THREE.Color };
  readonly uHorizon: { value: THREE.Color };
  readonly uMieHalo: { value: number };
  readonly uAlpenglow: { value: number };
  readonly uRainHaze: { value: number };
  readonly uCloudCover: { value: number };
  readonly uCloudAltitude: { value: number };
  readonly uSkyDiffuse: { value: THREE.Vector3 };
  readonly uCloudSunLo: { value: THREE.Vector3 };
  readonly uCloudSunMid: { value: THREE.Vector3 };
  readonly uCloudSunHi: { value: THREE.Vector3 };
  readonly uCloudSunVis: { value: THREE.Vector3 };
}

const syncSkyPrecomputed = (skyU: SkyPrecomputedUniforms): void => {
  const s = skyU.uSunDir.value;
  const sc = skyU.uSunColor.value;
  const z = skyU.uZenith.value;
  const h = skyU.uHorizon.value;
  const diff = evalPhysicalSkyDiffuse(
    [s.x, s.y, s.z],
    [sc.r, sc.g, sc.b],
    [z.r, z.g, z.b],
    [h.r, h.g, h.b],
    skyU.uMieHalo.value,
    skyU.uAlpenglow.value,
  );
  skyU.uSkyDiffuse.value.set(diff[0], diff[1], diff[2]);
  const storm = clamp01(skyU.uRainHaze.value);
  const cov0 = clamp01(skyU.uCloudCover.value);
  const effCover = cov0 + (Math.max(cov0, 0.88) - cov0) * storm;
  const baseAlt = Math.min(900, Math.max(90, skyU.uCloudAltitude.value));
  const slabThick = 145 + (290 - 145) * effCover;
  const slab = evalCloudSolarSlab(baseAlt, slabThick, s.y, skyU.uMieHalo.value);
  skyU.uCloudSunLo.value.set(slab.odLo[0], slab.odLo[1], slab.odLo[2]);
  skyU.uCloudSunMid.value.set(slab.odMid[0], slab.odMid[1], slab.odMid[2]);
  skyU.uCloudSunHi.value.set(slab.odHi[0], slab.odHi[1], slab.odHi[2]);
  skyU.uCloudSunVis.value.set(slab.vis[0], slab.vis[1], slab.vis[2]);
};

const withDrySkyBakeUniforms = <T>(
  skyU: SkyPrecomputedUniforms & {
    readonly uTime: { value: number };
    readonly uHasSkyLut: { value: number };
    readonly uGround: { value: THREE.Color };
  },
  skyBounceColor: THREE.Color,
  groundBounceColor: THREE.Color,
  fn: () => T,
): T => {
  const [sTime, sRain, sLut] = [skyU.uTime.value, skyU.uRainHaze.value, skyU.uHasSkyLut.value];
  const [sZen, sGnd] = [skyU.uZenith.value.clone(), skyU.uGround.value.clone()];
  const [sDiff, sLo, sMid, sHi, sVis] = [
    skyU.uSkyDiffuse.value.clone(),
    skyU.uCloudSunLo.value.clone(),
    skyU.uCloudSunMid.value.clone(),
    skyU.uCloudSunHi.value.clone(),
    skyU.uCloudSunVis.value.clone(),
  ];
  try {
    skyU.uTime.value = skyU.uRainHaze.value = skyU.uHasSkyLut.value = 0;
    skyU.uZenith.value.lerp(skyBounceColor, 0.35);
    skyU.uGround.value.lerp(groundBounceColor, 0.45);
    syncSkyPrecomputed(skyU);
    return fn();
  } finally {
    skyU.uTime.value = sTime;
    skyU.uRainHaze.value = sRain;
    skyU.uHasSkyLut.value = sLut;
    skyU.uZenith.value.copy(sZen);
    skyU.uGround.value.copy(sGnd);
    skyU.uSkyDiffuse.value.copy(sDiff);
    skyU.uCloudSunLo.value.copy(sLo);
    skyU.uCloudSunMid.value.copy(sMid);
    skyU.uCloudSunHi.value.copy(sHi);
    skyU.uCloudSunVis.value.copy(sVis);
  }
};

const syncAerialMeta = (
  aerial: AshfoxAerialUniforms,
  fogDensity: number,
  fogHeightFalloff: number,
  seaLevel: unknown,
  mistAlt: number,
  mistDensity: number,
  lampHaze: ReturnType<typeof createLampHazeUniforms>,
  cloudVol: ReturnType<typeof createCloudVolumeUniforms>,
  rain: number,
  daylight: number,
  horizon: THREE.Color,
  tier: LookQualityTier,
): void => {
  aerial.uAerialFogDensity.value = fogDensity;
  aerial.uAerialHeightFalloff.value = fogHeightFalloff;
  aerial.uAerialRefY.value = typeof seaLevel === 'number' ? seaLevel : 0;
  aerial.uAerialMistAltitude.value = mistAlt;
  aerial.uAerialMistDensity.value = mistDensity;
  syncLampHazeUniforms(lampHaze, fogDensity, mistDensity, rain, daylight, horizon);
  syncCloudVolumeUniforms(cloudVol, null, rain, tier);
};

const createWetTuningUniforms = (wTune: WetnessTuningSpec) => ({
  uAshfoxWetTuning: uVal(
    new THREE.Vector4(
      wTune.porosityDarkening,
      wTune.roughnessDrop,
      wTune.minWetRoughness,
      wTune.normalFlatten,
    ),
  ),
  uAshfoxWetRipple: uVal(
    new THREE.Vector4(
      wTune.rippleFrequency,
      wTune.rippleSpeed,
      wTune.verticalSheenGain,
      wTune.skyExposureDryCutoff,
    ),
  ),
});

const buildCloudInput = (
  skyU: {
    readonly uCloudAltitude: { value: number };
    readonly uCloudCover: { value: number };
    readonly uCloudDensity: { value: number };
    readonly uCloudContrast: { value: number };
    readonly uRainHaze: { value: number };
    readonly uTime: WorldFrameClock;
  },
  cloudVol: ReturnType<typeof createCloudVolumeUniforms>,
  camPos: THREE.Vector3,
  windScale: number,
  sunVis: SunVisibilityPass,
) => ({
  altitudeM: skyU.uCloudAltitude.value,
  coverage: skyU.uCloudCover.value,
  density: skyU.uCloudDensity.value,
  contrast: skyU.uCloudContrast.value,
  storm: skyU.uRainHaze.value,
  clockS: skyU.uTime.value,
  windScaleX: windScale,
  windScaleZ: windScale,
  windDirX: cloudVol.uCloudWindDir.value.x,
  windDirZ: cloudVol.uCloudWindDir.value.y,
  windSpeedMps: cloudVol.uCloudWindSpeed.value,
  camPos,
  cloudLayers: sunVis.tierSpec.cloudLayers,
});

const createWaterCloudEnvSync = (
  skyU: {
    readonly uCloudCover: { value: number };
    readonly uCloudDensity: { value: number };
    readonly uCloudContrast: { value: number };
    readonly uCloudAltitude: { value: number };
    readonly uTime: WorldFrameClock;
    readonly uRainHaze: { value: number };
  },
  cloudVol: ReturnType<typeof createCloudVolumeUniforms>,
  sunVisU: ReturnType<typeof createSunVisUniforms>,
) => {
  const env = {
    cloudCoverage: skyU.uCloudCover.value,
    cloudDensity: skyU.uCloudDensity.value,
    cloudContrast: skyU.uCloudContrast.value,
    cloudAltitude: skyU.uCloudAltitude.value,
    cloudWindDir: cloudVol.uCloudWindDir.value,
    cloudWindSpeed: cloudVol.uCloudWindSpeed.value,
    cloudTime: skyU.uTime.value,
    cloudStorm: skyU.uRainHaze.value,
    cloudFieldTex: sunVisU.uAshfoxCloudFieldTex.value,
    cloudFieldWindow: sunVisU.uAshfoxCloudFieldWindow.value,
    cloudFieldReady: sunVisU.uAshfoxCloudFieldReady.value,
  };
  return () => {
    env.cloudCoverage = skyU.uCloudCover.value;
    env.cloudDensity = skyU.uCloudDensity.value;
    env.cloudContrast = skyU.uCloudContrast.value;
    env.cloudAltitude = skyU.uCloudAltitude.value;
    env.cloudWindSpeed = cloudVol.uCloudWindSpeed.value;
    env.cloudTime = skyU.uTime.value;
    env.cloudStorm = skyU.uRainHaze.value;
    env.cloudFieldReady = sunVisU.uAshfoxCloudFieldReady.value;
    env.cloudFieldTex = env.cloudFieldReady > 0.5 ? sunVisU.uAshfoxCloudFieldTex.value : null;
    return env;
  };
};

interface WorldAtmoMeta {
  readonly seaLevel?: number;
  readonly atmosphere?: WorldAtmosphereWire;
  readonly cameraSpawn?: AshfoxWorldCameraSpawn;
  readonly worldState?: AshfoxWorldStateMeta;
}

const createSkyPrecomputedUniforms = () => ({
  uSkyLut: uVal<THREE.Texture | null>(null),
  uHasSkyLut: uVal(0),
  uSkyDiffuse: uVal(new THREE.Vector3()),
  uCloudSunLo: uVal(new THREE.Vector3()),
  uCloudSunMid: uVal(new THREE.Vector3()),
  uCloudSunHi: uVal(new THREE.Vector3()),
  uCloudSunVis: uVal(new THREE.Vector3()),
});

const syncLightingSchedule = (
  root: THREE.Object3D | null,
  stage: string | undefined,
  schedule: ResolvedLightSchedule,
): void => {
  if (root && stage) getWorldLighting(root)?.setStage(stage, schedule);
};

const applyInitialWeather = (
  initial: ResolvedWorldAtmoStage,
  wetness: WetnessController,
  uniforms: AshfoxWetnessUniforms,
): void => {
  if (!initial.weather) return;
  wetness.setWetness({
    rainIntensity: initial.weather.rain,
    surfaceWetness: initial.weather.wetness,
    puddleCoverage: initial.weather.puddleLevel,
    rippleRate: initial.weather.rippleRate,
  });
  syncWetnessUniforms(uniforms, wetness);
};

export function createAshfoxWorldAtmosphere(
  scene: THREE.Scene,
  renderer?: THREE.WebGLRenderer,
  options?: {
    readonly tuning?: AtmoTuningSpec;
    readonly waterTuning?: WaterTuningSpec;
    readonly wetnessTuning?: WetnessTuningSpec;
    readonly wetnessController?: WetnessController;
    readonly quality?: LookQualityTier;
  },
): AshfoxWorldAtmosphere {
  const tuning = options?.tuning ?? WORLD_ATMO_TUNING;
  const tier: LookQualityTier = options?.quality ?? 'balanced';
  const qualitySpec: LookQualitySpec = LOOK_QUALITY_TIERS[tier];
  const aerial = createAerialUniforms(tuning);
  let skyVisibleRef: THREE.Mesh | null = null;
  let localSunVis: SunVisibilityPass | null = null;
  let sharedSunVis: SunVisibilityPass | null = null;
  const sunVisUniforms = createSunVisUniforms(SUN_VISIBILITY_TIERS[tier]);
  const lampHazeUniforms = createLampHazeUniforms();
  const cloudVolumeUniforms = createCloudVolumeUniforms(tier);
  const worldMaterialAerial = { ...aerial, ...sunVisUniforms, ...lampHazeUniforms };
  const resolveSunVis = (createIfMissing = false): SunVisibilityPass | null => {
    const registered = worldRoot ? getWorldSunVisibilityPass(worldRoot) : undefined;
    if (registered) {
      if (localSunVis) {
        localSunVis.dispose();
        localSunVis = null;
      }
      if (sharedSunVis !== registered) {
        sharedSunVis?.setUniformMirror(null);
        sharedSunVis = registered;
      }
      registered.setUniformMirror(sunVisUniforms);
      return registered;
    }
    sharedSunVis?.setUniformMirror(null);
    sharedSunVis = null;
    if (!localSunVis && createIfMissing) {
      localSunVis = new SunVisibilityPass(tier, () => Boolean(skyVisibleRef?.visible));
      localSunVis.setUniformMirror(sunVisUniforms);
      localSunVis.attachToGroup(group);
    }
    return localSunVis;
  };
  const skyU = {
    uZenith: uVal(new THREE.Color(tuning.fallbackSkyColor)),
    uHorizon: uVal(new THREE.Color(tuning.fallbackHorizonColor)),
    uHaze: uVal(new THREE.Color(tuning.fallbackFogColor)),
    uGround: uVal(new THREE.Color(tuning.hemiGroundCoolHex)),
    uSunDir: uVal(new THREE.Vector3(0, 1, 0)),
    uSunColor: uVal(new THREE.Color('#fff5e4')),
    uTime: new WorldFrameClock(),
    uCloudCover: uVal(tuning.defaultCloudCoverage),
    uCloudAltitude: uVal(tuning.defaultCloudAltitude),
    uCloudDensity: uVal(tuning.defaultCloudDensity),
    uCloudContrast: uVal(tuning.defaultCloudContrast),
    uCloudLayers: uVal(qualitySpec.cloudLayers),
    ...cloudVolumeUniforms,
    uMieHalo: uVal(tuning.defaultMieHalo),
    uAlpenglow: uVal(tuning.defaultAlpenglow),
    uGradeCool: uVal(new THREE.Vector3(1, 1, 1)),
    uGradeWarm: uVal(new THREE.Vector3(1, 1, 1)),
    uRainHaze: uVal(0),
    uAerialFogDensity: uVal(tuning.fallbackFogDensity),
    uAerialHeightFalloff: aerial.uAerialHeightFalloff,
    uAerialRefY: aerial.uAerialRefY,
    uAshfoxUnderwater: aerial.uAshfoxUnderwater,
    uAshfoxUnderwaterTint: aerial.uAshfoxUnderwaterTint,
    ...createSkyPrecomputedUniforms(),
  };
  let envContextDirty = false;
  const skyLut = createWorldSkyLut(skyU, () => {
    envContextDirty = true;
  });
  // Fresh private ShaderMaterial per mount; first disposed mount anchors the live runtime's programs.
  const skyMat = createSkyMaterial(skyU);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(tuning.skyRadius, 32, 16), skyMat);
  sky.name = 'ashfoxWorldSky';
  let lastMainCam: THREE.Camera | null = null;
  bindSkyMainCamTracker(sky, scene, (cam) => (lastMainCam = cam));
  sky.frustumCulled = false;
  sky.renderOrder = 900;
  skyVisibleRef = sky;
  const skyFrame = createSkyFrame(sky, cloudVolumeUniforms, lampHazeUniforms, aerial);
  const hemi = new THREE.HemisphereLight('#bcd6f5', tuning.hemiGroundCoolHex, tuning.hemiDayBase);
  hemi.name = 'ashfoxWorldSkyFill';
  const group = new THREE.Group();
  group.name = 'ashfoxWorldAtmosphere';
  group.add(sky, hemi);
  group.visible = false;
  scene.add(group);
  const wTune = options?.wetnessTuning ?? WETNESS_TUNING;
  const ownsWetness = !options?.wetnessController;
  const wetness = options?.wetnessController ?? new WetnessController(DEFAULT_WETNESS_STATE);
  const shore = createWorldShoreStore();
  const wetnessUniforms: AshfoxWetnessUniforms = {
    uAshfoxSnowIntensity: uVal(0),
    uAshfoxRainIntensity: uVal(0),
    uAshfoxSurfaceWetness: uVal(0),
    uAshfoxPuddleCoverage: uVal(0),
    uAshfoxRippleTime: uVal(0),
    uAshfoxShoreMap: uVal(shore.emptyTexture),
    uAshfoxShoreBounds: uVal(new THREE.Vector4(0, 0, 0, 0)),
    uAshfoxShoreRange: uVal(new THREE.Vector4(0, 1, 0, 0)),
    ...createWetTuningUniforms(wTune),
  };
  syncWetnessUniforms(wetnessUniforms, wetness);
  const lightBake: AshfoxLightBakeUniforms = {
    uAshfoxBlockLightColor: uVal(new THREE.Color('#ffc27a')),
    uAshfoxBlockLightGain: uVal(0),
    uAshfoxStageLightScale: uVal(1),
  };
  const materials = createWorldMaterialStore(
    { ...worldMaterialAerial, uRainHaze: skyU.uRainHaze },
    wetnessUniforms,
    lightBake,
  );
  const readMeta = (): WorldAtmoMeta | undefined =>
    (worldRoot?.userData as { worldMeta?: WorldAtmoMeta } | undefined)?.worldMeta;
  const sceneUd = scene.userData as {
    __ashfoxStage?: string;
    __ashfoxAtmosphereProfile?: boolean;
    __ashfoxAerial?: AshfoxAerialUniforms;
  };
  const sunDir = new THREE.Vector3(0, 1, 0);
  const lightDir = new THREE.Vector3(0, 1, 0);
  const sunColor = new THREE.Color('#fff5e4');
  const skyIrradiance = new THREE.Color('#91b9e4');
  const waterSkyColor = new THREE.Color(tuning.fallbackSkyColor);
  const waterHorizonColor = new THREE.Color(tuning.fallbackHorizonColor);
  const gradeHorizon = new THREE.Vector3(1, 1, 1);
  const gradeMie = new THREE.Vector3(1, 1, 1);
  const skyBounceColor = new THREE.Color('#70a0ff');
  const groundBounceColor = new THREE.Color('#7a8a52');
  let stageDaylight = 1;
  const fillColor = new THREE.Color();
  const neutralFill = new THREE.Color(0xffffff);
  const nightSkyFill = new THREE.Color(tuning.nightSkyFillHex);
  const nightBounceFill = new THREE.Color(tuning.nightBounceFillHex);
  const canopy = new CanopyVisibilityOwner();
  let csm: ThreeCsm | null = null;
  const csmProjection = new THREE.Matrix4();
  let sunLight: THREE.DirectionalLight | null = null;
  let attached = false;
  let enabled = false;
  let fog: THREE.FogExp2 | null = null;
  let envRT: THREE.WebGLRenderTarget | null = null;
  let envBakerGen = 0;
  let lastBakedKey: string | null = null;
  let pendingBake = false;
  let savedState: {
    env: THREE.Texture | null;
    envIntensity: number;
    bg: THREE.Scene['background'];
    fog: THREE.Scene['fog'];
    host: ReturnType<typeof readHostState> | null;
  } | null = null;
  let lastAppliedEv: number | undefined;
  const syncExposure = (): void => {
    const meta = readMeta();
    const ev = meta?.cameraSpawn?.camera?.exposure.targetEv ?? meta?.atmosphere?.exposureEv;
    if (renderer && ev !== undefined && ev !== lastAppliedEv) {
      renderer.toneMappingExposure = 2 ** ev;
      lastAppliedEv = ev;
    }
  };
  let worldRoot: THREE.Object3D | null = null;
  let sunIntensity = tuning.sunKeyScale;
  let environmentIntensity = WORLD_SCENE_ENV_BASE;
  const cascades = new WorldCascades();
  const syncSunVisibility = (): void => {
    const sunVis = resolveSunVis();
    if (!sunVis) return;
    const windScale = 1 + wetness.getState().rainIntensity * 2;
    const fogExt = aerial.uAerialFogDensity.value + aerial.uAerialMistDensity.value;
    sunVis.uniforms.uAshfoxShaftParams.value.x = Math.max(0, fogExt);
    sunVis.updateFromAtmosphere(
      csm,
      cascades.getDirtyMask(),
      sunDir,
      sunColor,
      sunIntensity,
      buildCloudInput(skyU, cloudVolumeUniforms, skyFrame.cam, windScale, sunVis),
      renderer,
    );
    syncSunVisUniformValues(sunVisUniforms, sunVis.uniforms);
  };
  const clearEnvBake = (pending: boolean): void => {
    envRT?.dispose();
    envRT = null;
    lastBakedKey = null;
    pendingBake = pending;
  };
  const bakeEnvironment = (force = false): void => {
    if (!renderer) return;
    const gen = getSkyBakeGeneration(renderer);
    const stale = envContextDirty || envBakerGen !== gen;
    // Capture the effective shader inputs and look bounce tints, not the stage label or weather fog.
    const key = envBakeKey(skyMat.uniforms, skyBounceColor, groundBounceColor);
    if (canReuseEnvBake(force, !stale, lastBakedKey === key, envRT)) {
      pendingBake = false;
      return;
    }
    envRT?.dispose();
    envRT = null;
    envRT = bakeEnvSceneWithPool(
      renderer,
      sky.geometry,
      skyMat,
      tuning.skyRadius,
      skyU,
      skyBounceColor,
      groundBounceColor,
    );
    envBakerGen = gen;
    lastBakedKey = key;
    envContextDirty = false;
    pendingBake = false;
  };

  const prepareMeshes = (root: THREE.Object3D, precollected?: readonly THREE.Mesh[]): void => {
    if (root === worldRoot && !('isMesh' in root)) {
      // Direct world children are the unloadable stream roots (or persistent world assets).
      for (const child of root.children) prepareMeshes(child);
      return;
    }
    const meshes = precollected ?? collectRootMeshes(root);
    bindWorldRootPom(
      root,
      worldRoot ?? root,
      { waterTuning: options?.waterTuning, quality: tier },
      meshes,
    );
    syncWorldFloraSunDir(root, sunDir, meshes);
    const bound = new Set<THREE.Material>();
    const usePcss = Boolean(csm && qualitySpec.shadowFilter === 'pcss');
    const rootCanopy: THREE.Mesh[] = [];
    for (const mesh of meshes) {
      if (bindCanopyMesh(mesh)) {
        rootCanopy.push(mesh);
        continue;
      }
      materials.prepareMesh(mesh, findEntityWetExposureOwner(mesh) ?? root, csm, usePcss, bound);
    }
    canopy.sync(root, rootCanopy);
  };

  const disposeUnshadowedSun = (): void => {
    if (!sunLight) return;
    sunLight.target.removeFromParent();
    sunLight.removeFromParent();
    sunLight.dispose?.();
    sunLight = null;
  };

  const ensureUnshadowedSun = (): void => {
    if (!sunLight) {
      sunLight = new THREE.DirectionalLight(sunColor, sunIntensity);
      sunLight.name = 'ashfoxWorldSunLight';
      sunLight.castShadow = false;
      group.add(sunLight, sunLight.target);
    }
    sunLight.color.copy(sunColor);
    sunLight.intensity = sunIntensity;
    sunLight.position.copy(lightDir).multiplyScalar(100);
    sunLight.updateMatrixWorld();
  };

  const ensureCsm = (camera?: THREE.Camera): void => {
    if (renderer && !renderer.shadowMap.enabled) {
      ensureUnshadowedSun();
      return;
    }
    disposeUnshadowedSun();
    if (csm || !camera) return;
    csm = threeAdapter().materialHooks.createCsm({
      camera,
      parent: group,
      cascades: qualitySpec.csmCascades,
      maxFar: qualitySpec.csmMaxFar,
      mode: 'custom',
      customSplitsCallback: computeCsmSplits,
      shadowMapSize: qualitySpec.csmMapSize,
      shadowBias: CSM_SHADOW_BIAS,
      lightDirection: lightDir.clone().negate(),
      lightIntensity: sunIntensity,
      lightFar: CSM_LIGHT_FAR,
      lightMargin: CSM_LIGHT_MARGIN,
    });
    csm.fade = true;
    csmProjection.copy(camera.projectionMatrix);
    csm.lights.forEach((l, idx) => {
      l.shadow.normalBias = CSM_SHADOW_NORMAL_BIAS;
      l.shadow.radius = CSM_SHADOW_RADIUS;
      l.color.copy(sunColor);
      l.intensity = sunIntensity;
      if (idx > 0) {
        l.shadow.autoUpdate = false;
        l.shadow.needsUpdate = true;
      }
    });
    cascades.reset();
    const sunVis = resolveSunVis(true);
    if (renderer && sunVis) sunVis.ensureAtlas(renderer, csm);
    syncSunVisibility();
    if (worldRoot && attached) prepareMeshes(worldRoot);
  };

  const applyStage = (
    plain?: AshfoxWorldTimeStage,
    weatherMult = 1,
  ): { readonly resolved: ResolvedWorldAtmoStage; readonly schedule: ResolvedLightSchedule } => {
    const meta = readMeta();
    const resolved = resolveWorldAtmoStage(
      plain
        ? { timeStages: [plain], defaultStage: meta?.worldState?.defaultStage ?? plain.stage }
        : meta?.worldState,
      plain?.stage,
      tuning,
      meta?.atmosphere,
    );
    const metaProfile = meta?.worldState?.urbanStageLighting;
    const p = computeWorldStageParams(resolved, weatherMult, metaProfile, tuning);
    const { sun } = p;
    sunDir.set(sun.sunDir[0], sun.sunDir[1], sun.sunDir[2]).normalize();
    lightDir.set(sun.lightDir[0], sun.lightDir[1], sun.lightDir[2]).normalize();
    const grade = meta?.atmosphere?.grade;
    if (grade) {
      computeGradeTint(grade.coolRgb, skyU.uGradeCool.value);
      computeGradeTint(grade.warmRgb, skyU.uGradeWarm.value);
    } else {
      skyU.uGradeCool.value.set(1, 1, 1);
      skyU.uGradeWarm.value.set(1, 1, 1);
    }
    skyU.uZenith.value.set(resolved.skyColor).multiplyScalar(SKY_ZENITH_SCALE);
    skyU.uHorizon.value.set(resolved.horizonColor);
    skyU.uHaze.value.set(resolved.fogColor);
    skyU.uCloudCover.value = resolved.cloudCoverage;
    skyU.uCloudAltitude.value = resolved.cloudAltitude;
    skyU.uCloudDensity.value = resolved.cloudDensity;
    skyU.uCloudContrast.value = resolved.cloudContrast;
    skyU.uMieHalo.value = resolved.mieHalo;
    skyU.uAlpenglow.value = resolved.alpenglow;
    aerial.uAerialSunDir.value.copy(sunDir);
    stageDaylight = p.horizonDaylight;
    skyBounceColor.setRGB(...p.skyBounceNorm);
    setSrgbBytes(groundBounceColor, resolved.groundBounceRgb);
    setSrgbBytes(lightBake.uAshfoxBlockLightColor.value, resolved.blockLightRgb);
    lightBake.uAshfoxBlockLightGain.value = p.schedule.emissiveGain * BLOCK_LIGHT_BOUNCE_GAIN;
    sunColor.set(sun.sunHex);
    sunIntensity = sun.sunIntensity;
    lightBake.uAshfoxStageLightScale.value = sun.stageLightScale;
    if (p.nightness > tuning.nightKeyTintThreshold)
      sunColor.lerp(nightSkyFill, p.nightness * tuning.nightKeyTintMix);
    updateStageHemiAndSun(
      hemi,
      sunColor,
      skyU.uZenith.value,
      skyU.uHaze.value,
      skyBounceColor,
      groundBounceColor,
      neutralFill,
      nightSkyFill,
      nightBounceFill,
      fillColor,
      resolved,
      p,
      tuning,
    );
    environmentIntensity = p.environmentIntensity;
    if (attached && enabled && envRT) scene.environmentIntensity = environmentIntensity;
    if (csm) {
      csm.lightDirection.copy(lightDir).negate();
      csm.lights.forEach((l, idx) => {
        l.color.copy(sunColor);
        l.intensity = sunIntensity;
        if (idx > 0) l.shadow.needsUpdate = true;
      });
      cascades.invalidate();
    }
    if (sunLight) ensureUnshadowedSun();
    scaleColor(hemi.color, skyU.uGradeCool.value);
    scaleColor(hemi.groundColor, skyU.uGradeCool.value);
    scaleWaterSky(waterSkyColor, waterHorizonColor, skyIrradiance, skyU, p.horizonDaylight);
    skyU.uGround.value
      .copy(skyU.uHaze.value)
      .multiplyScalar(SKY_GROUND_SCALE)
      .lerp(groundBounceColor, p.groundBounceMix);
    skyU.uSunDir.value.copy(sunDir);
    skyU.uSunColor.value.copy(sunColor).multiplyScalar(p.skySunScale);
    syncAerialHorizonBasis(
      aerial,
      sunDir.y,
      skyU.uSunColor.value,
      skyU.uZenith.value,
      skyU.uHorizon.value,
      resolved.mieHalo,
      resolved.alpenglow,
    );
    skyU.uRainHaze.value = p.rainHaze;
    skyU.uAerialFogDensity.value = resolveDryFogDensity(resolved, metaProfile);
    syncSkyPrecomputed(skyU);
    gradeHorizon.copy(skyU.uGradeCool.value).lerp(skyU.uGradeWarm.value, p.gradeHorizonMix);
    scaleAerialForDaylight(aerial, gradeHorizon, gradeMie, skyU.uGradeWarm.value, p.gradeMieMix);
    syncRainMistAerial(aerial, p.rainHaze, p.horizonDaylight);
    syncAerialMeta(
      aerial,
      p.fogDensity,
      resolved.fogHeightFalloff,
      meta?.seaLevel,
      resolved.valleyMistAltitude,
      resolved.valleyMistDensity,
      lampHazeUniforms,
      cloudVolumeUniforms,
      wetness.getState().rainIntensity,
      p.horizonDaylight,
      skyU.uHorizon.value,
      tier,
    );
    sceneUd.__ashfoxStage = resolved.stage;
    sceneUd.__ashfoxAtmosphereProfile = metaProfile;
    fog = syncFogAndClear(
      fog,
      skyU.uHaze.value,
      gradeHorizon,
      gradeMie,
      p.fogDensity,
      p.horizonDaylight,
      p.rainHaze,
    );
    if (attached && enabled && renderer) {
      renderer.setClearColor(fog.color, 1);
      skyLut.ensureBaked(renderer);
    }
    if (worldRoot) syncWorldFloraSunDir(worldRoot, sunDir);
    syncSunVisibility();
    return { resolved, schedule: p.schedule };
  };

  const applyEnabled = (): void => {
    const on = attached && enabled;
    group.visible = on;
    canopy.setSuppressed(on);
    if (on) {
      savedState ??= {
        env: scene.environment,
        envIntensity: scene.environmentIntensity,
        bg: scene.background,
        fog: scene.fog,
        host: renderer ? readHostState(renderer) : null,
      };
      if (renderer) skyLut.ensureBaked(renderer);
      if (pendingBake || !envRT || isEnvBakeStale(renderer, envContextDirty, envRT, envBakerGen))
        bakeEnvironment();
      if (envRT) {
        scene.environment = envRT.texture;
        scene.environmentIntensity = environmentIntensity;
      }
      scene.background = null;
      scene.fog = fog;
      sceneUd.__ashfoxAerial = aerial;
      lastAppliedEv = undefined;
      syncExposure();
      if (renderer && fog) renderer.setClearColor(fog.color, 1);
    } else if (savedState) {
      if (sceneUd.__ashfoxAerial === aerial) delete sceneUd.__ashfoxAerial;
      aerial.uAshfoxUnderwater.value = 0;
      scene.environment = savedState.env;
      scene.environmentIntensity = savedState.envIntensity;
      scene.background = savedState.bg;
      scene.fog = savedState.fog;
      // Restore host exposure, clear color and alpha together once per active interval.
      if (renderer && savedState.host) restoreHostState(renderer, savedState.host);
      lastAppliedEv = undefined;
      savedState = null;
    }
  };

  const scheduleBake = (force = false): void => {
    if (enabled) {
      if (renderer) skyLut.ensureBaked(renderer, force);
      bakeEnvironment(force);
      applyEnabled();
    } else {
      skyLut.invalidate();
      if (force) lastBakedKey = null;
      pendingBake = true;
    }
  };

  const commitStage = (
    plain: AshfoxWorldTimeStage | undefined,
    weatherMult: number,
    bake: boolean,
  ): void => {
    const { resolved, schedule } = applyStage(plain, weatherMult);
    syncLightingSchedule(worldRoot, plain ? plain.stage : resolved.stage, schedule);
    materials.syncEmissive();
    if (bake) scheduleBake(false);
  };

  const syncWaterCloudEnv = createWaterCloudEnvSync(skyU, cloudVolumeUniforms, sunVisUniforms);

  const api: AshfoxWorldAtmosphere = {
    attach(root, camera) {
      worldRoot = root;
      resolveSunVis(true);
      getWorldLighting(root)?.attachPointShadows(scene);
      fog = null;
      clearEnvBake(true);
      const { resolved: initial, schedule } = applyStage();
      if (readMeta()?.worldState) syncLightingSchedule(root, initial.stage, schedule);
      applyInitialWeather(initial, wetness, wetnessUniforms);
      if (camera) ensureCsm(camera);
      prepareMeshes(root);
      attached = true;
      if (enabled) applyEnabled();
    },
    prepareRoot: (root, meshes) => {
      if (attached) prepareMeshes(root, meshes);
    },
    releaseRoot: (root) => {
      canopy.release(root);
      materials.releaseRoot(root);
    },
    detach() {
      enabled = false;
      applyEnabled();
      canopy.clear();
      attached = false;
      materials.dispose();
      worldRoot = null;
      fog = null;
      clearEnvBake(false);
      envContextDirty = false;
      skyLut.dispose();
      sharedSunVis?.detachCsm(csm);
      sharedSunVis?.setUniformMirror(null);
      sharedSunVis = null;
      localSunVis?.dispose();
      localSunVis = null;
      csm?.remove();
      for (const light of csm?.lights ?? []) light.dispose();
      csm?.dispose();
      csm = null;
      disposeUnshadowedSun();
    },
    setEnabled: (next) => {
      enabled = Boolean(next);
      applyEnabled();
      return attached && enabled;
    },
    update(camera, delta = 0) {
      if (!attached || !enabled) return;
      if (renderer) {
        restoreSkyIfNeeded(
          renderer,
          skyLut,
          isEnvBakeStale(renderer, envContextDirty, envRT, envBakerGen),
          Boolean(envRT),
          bakeEnvironment,
          () => {
            scene.environment = envRT?.texture ?? scene.environment;
          },
        );
      }
      syncExposure();
      skyU.uTime.advance(delta);
      if (ownsWetness && delta > 0) wetness.update(delta);
      syncWetnessUniforms(wetnessUniforms, wetness);
      if (worldRoot) getWorldLighting(worldRoot)?.update(camera, delta);
      if (!camera) return;
      resolveCameraWorldPosition(camera, skyFrame.cam);
      applySkyFrameUniforms(
        skyFrame,
        wetness.getState().rainIntensity,
        stageDaylight,
        skyU.uHorizon.value,
      );
      ensureCsm(camera);
      if (csm) {
        cascades.update(csm, camera);
        csmProjection.copy(camera.projectionMatrix);
      }
      syncSunVisibility();
    },
    updateStill(camera) {
      if (!attached || !enabled) return;
      if (worldRoot) getWorldLighting(worldRoot)?.reset();
      if (csm) {
        setStillCamera(csm, camera, csmProjection);
        cascades.still(camera);
      }
      this.update(camera, 0);
    },
    setStage(plain, opts) {
      if (attached && plain) commitStage(plain, opts?.weatherMultiplier ?? 1, Boolean(opts?.bake));
    },
    resetStage() {
      if (!attached) return false;
      commitStage(undefined, 1, true);
      return true;
    },
    rebake: () => {
      if (attached) scheduleBake(true);
    },
    isAttached: () => attached,
    isActive: () => attached && enabled,
    setSubterraneanFactor: (factor) => {
      aerial.uCameraSubterraneanFactor.value = clamp01(factor);
    },
    setWetness: (partial) => {
      const next = wetness.setWetness(partial);
      syncWetnessUniforms(wetnessUniforms, wetness);
      return next;
    },
    getWetness: () => wetness.getState(),
    setShoreGrid: (grid) => shore.update(grid, wetnessUniforms),
    syncWetness: () => syncWetnessUniforms(wetnessUniforms, wetness),
    getWetnessUniforms: () => wetnessUniforms,
    getWaterEnv: () => {
      const wet = wetness.getState();
      return {
        sunDir,
        sunColor,
        skyColor: waterSkyColor,
        horizonColor: waterHorizonColor,
        aerial: attached && enabled ? aerial : null,
        skyIrradiance,
        daylight: stageDaylight,
        ...syncWaterCloudEnv(),
        readCloudEnv: syncWaterCloudEnv,
        rainIntensity: wet.rainIntensity,
        wetness: wet.surfaceWetness,
        rippleTime: wetness.getRippleTime(),
        rippleRate: wetness.getRippleRate(),
      };
    },
    getSkyColor: () => skyU.uZenith.value,
    getSunDirection: () => sunDir.clone(),
    getSunColor: () => sunColor.clone(),
    dispose() {
      lastMainCam = anchorMainSkyProgram(
        renderer,
        lastMainCam,
        sky.geometry,
        skyMat.uniforms,
        scene,
      );
      this.detach();
      shore.dispose();
      group.removeFromParent();
      sky.geometry.dispose();
      skyMat.dispose();
    },
  };
  return api;
}
