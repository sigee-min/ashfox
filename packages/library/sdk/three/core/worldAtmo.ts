import * as THREE from 'three';
import { ART_DIRECTION_STAGES } from '../../spec/artDirection';
import { WORLD_ATMO_TUNING, type AtmoTuningSpec } from '../../spec/atmo';
import { LOOK_QUALITY_TIERS, type LookQualitySpec, type LookQualityTier } from '../../spec/look';
import { WORLD_WATER_TUNING, type WaterTuningSpec } from '../../spec/water';
import {
  DEFAULT_WETNESS_STATE,
  WETNESS_TUNING,
  WetnessController,
  type WetnessTuningSpec,
} from '../../spec/wetness';
import type { ResolvedCamera } from '../../spec/camera';
import type { WorldAtmosphereWire } from '../../spec/lookWire';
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
  computeWorldFogDensity,
  computeWorldStageParams,
  evalCloudSolarSlab,
  nightStormHorizonLuma,
  resolveWorldAtmoStage,
  type ResolvedLightSchedule,
  type ResolvedWorldAtmoStage,
} from './worldAtmoMath';
import { roomSchedule } from './worldInteriorLighting';
import type {
  AshfoxWetnessUniforms,
  AshfoxWorldAtmosphere,
  AshfoxWorldWaterEnv,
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
import {
  createBlockMaterial,
  createRayMaterial,
  createSkyDome,
  createSkyDomeMaterial,
  createSkyMaterial,
} from './worldSkyCloud';
import { createLampHazeUniforms, syncLampHazeUniforms } from './lampHaze';
import { parseGlslSections } from './glslSections';

/** Elevations of the sky table: 64 stay within 0.23 display codes, and 32 to 256 give nearly the same. */
const SKY_LUT_ROWS = 64;
/** Three columns of sky terms, one of the sun disc, and one of what a stage reads once. */
const SKY_LUT_COLUMNS = 5;
/**
 * Samples of the sky integral in Three.js, along the view and toward the sun: those of the converged
 * reference, which differs from 384 and 48 by at most 0.15 display codes.
 */
export const SKY_SAMPLES = Object.freeze({ view: 256, sun: 32 });
const SKY_LUT_VERT = 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }';

const LUT_UNIFORMS = [
  'uniform vec3 uSunDir;',
  'uniform vec3 uSunColor;',
  'uniform vec3 uZenith;',
  'uniform vec3 uHorizon;',
  'uniform float uMieHalo;',
  'uniform float uAlpenglow;',
].join('\n');

// The fourth column: the four fog vectors (horizon base with its alpenglow, horizon Rayleigh,
// horizon Mie, upper Rayleigh) and the sky light on clouds.
const LUT_STAGE = `mat3 stageTerms(float mu) {
  return ashfoxSkyTerms(mu, uSunDir.y, uSunColor, uZenith, uHorizon, uMieHalo, ${SKY_SAMPLES.view}, ${SKY_SAMPLES.sun});
}
vec3 stageSky(vec3 dir) {
  return ashfoxEvalPhysicalSky(dir, uSunDir, uSunColor, uZenith, uHorizon, uMieHalo, uAlpenglow, ${SKY_SAMPLES.view}, ${SKY_SAMPLES.sun});
}
vec3 stageValue(int which) {
  if (which == 4) {
    vec2 toSun = length(uSunDir.xz) > 0.001 ? normalize(uSunDir.xz) : vec2(1.0, 0.0);
    return stageSky(vec3(0.0, 1.0, 0.0)) * 0.45
      + stageSky(normalize(vec3(toSun.x, 0.08, toSun.y))) * 0.3
      + stageSky(normalize(vec3(-toSun.x, 0.08, -toSun.y))) * 0.25;
  }
  mat3 terms = stageTerms(which == 3 ? 0.14 : 0.001);
  if (which == 1 || which == 3) return terms[0];
  if (which == 2) return terms[1];
  float glow = 0.25 * exp(-0.001 * 5.5) * smoothstep(-0.08, 0.04, uSunDir.y)
    * (1.0 - smoothstep(0.1, 0.38, uSunDir.y)) * clamp(uAlpenglow, 0.0, 1.5);
  return terms[2] + uSunColor * vec3(0.24, 0.11, 0.03) * glow;
}`;

const LUT_MAIN = `void main() {
  float s = floor(gl_FragCoord.x) / ${SKY_LUT_ROWS - 1}.0;
  float mu = 0.001 + 0.999 * s * s;
  int column = int(gl_FragCoord.y);
  if (column == 4) {
    gl_FragColor = vec4(stageValue(int(gl_FragCoord.x)), 1.0);
    return;
  }
  if (column == 3) {
    gl_FragColor = ashfoxSunDiscTerms(uSunDir, uMieHalo, ${SKY_SAMPLES.sun});
    return;
  }
  gl_FragColor = vec4(stageTerms(mu)[column], 1.0);
}`;

function buildSkyLutFragmentShader(worldSkyFrag: string): string {
  const physical = parseGlslSections(worldSkyFrag).physical;
  if (!physical) throw new Error('worldSkyFrag is missing // @section physical');
  return `${LUT_UNIFORMS}\n${physical}\n${LUT_STAGE}\n${LUT_MAIN}\n`;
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
  rayMat: THREE.ShaderMaterial | null;
  blockMat: THREE.ShaderMaterial | null;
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
  pool.rayMat?.dispose();
  pool.rayMat = null;
  pool.blockMat?.dispose();
  pool.blockMat = null;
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
      rayMat: null,
      blockMat: null,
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
  slot: 'lutMat' | 'envSkyMat' | 'skyMat' | 'rayMat' | 'blockMat',
  geometry: THREE.BufferGeometry,
  uniforms: SkyUniformMap,
  create: (u: SkyUniformMap) => THREE.ShaderMaterial,
  targetScene: THREE.Scene,
  camera: THREE.Camera,
  graded = false,
): void {
  const pool = LIVE_SKY_BAKE_POOLS.get(renderer);
  if (!pool || pool.disposed || pool[slot]) return;
  const anchor = create(createSkyUniformStubs(uniforms));
  const mesh = new THREE.Mesh(geometry, anchor);
  mesh.frustumCulled = false;
  renderer.compile(mesh, camera, targetScene);
  if (graded) {
    // The post graph draws the same sky into a linear target, which is a program of its own.
    const linear = new THREE.WebGLRenderTarget(1, 1);
    const previous = renderer.getRenderTarget();
    renderer.setRenderTarget(linear);
    renderer.compile(mesh, camera, targetScene);
    renderer.setRenderTarget(previous);
    linear.dispose();
  }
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
  fillSkyTable: () => void,
): THREE.WebGLRenderTarget {
  const envScene = new THREE.Scene();
  const envSky = new THREE.Mesh(geometry, skyMat);
  envSky.scale.setScalar(10 / skyRadius);
  envScene.add(envSky);
  // Keep weather haze reset during PMREM baking while sky cloud distance transmittance
  // uses the authored dry atmospheric density rather than the ground-level rain curtain.
  const runBake = () => {
    fillSkyTable();
    const lease = acquireSkyEnvBaker(renderer);
    try {
      return lease.value.bake(envScene);
    } finally {
      lease.release();
    }
  };
  const envRT = withDrySkyBakeUniforms(skyU, skyBounceColor, groundBounceColor, runBake);
  fillSkyTable();
  anchorEnvSkyProgram(renderer, envRT, geometry, skyMat.uniforms, envScene);
  return envRT;
}

function anchorMainSkyProgram(
  renderer: THREE.WebGLRenderer | undefined,
  camera: THREE.Camera | null,
  geometry: THREE.BufferGeometry,
  uniforms: SkyUniformMap,
  scene: THREE.Scene,
): void {
  if (renderer && camera) {
    anchorSkyProgram(
      renderer,
      'skyMat',
      geometry,
      uniforms,
      createSkyDomeMaterial,
      scene,
      camera,
      true,
    );
  }
}

/**
 * The cloud pass is drawn from inside the sky, into targets of its own: its programs start with the
 * mount, so no frame waits for them, and stay for the next one.
 */
function anchorCloudPrograms(
  renderer: THREE.WebGLRenderer | undefined,
  sky: THREE.Mesh,
  uniforms: SkyUniformMap,
  start?: (sky: THREE.Mesh, clouds: THREE.Material[]) => void,
): void {
  if (!renderer) return;
  const { geometry } = sky;
  const into = new THREE.WebGLRenderTarget(1, 1, {
    count: 2,
    type: THREE.HalfFloatType,
  });
  const [bare, flat] = [new THREE.Scene(), new THREE.OrthographicCamera()];
  withRenderState(renderer, () => {
    renderer.setRenderTarget(into);
    anchorSkyProgram(renderer, 'rayMat', geometry, uniforms, createRayMaterial, bare, flat);
    anchorSkyProgram(renderer, 'blockMat', geometry, uniforms, createBlockMaterial, bare, flat);
  });
  into.dispose();
  const pool = LIVE_SKY_BAKE_POOLS.get(renderer);
  start?.(
    sky,
    [pool?.rayMat, pool?.blockMat].filter((m) => m != null),
  );
}

const bindSkyCameras = (
  { sky, envMaterial }: ReturnType<typeof createSkyDome>,
  scene: THREE.Scene,
  setCam: (cam: THREE.Camera) => void,
): void => {
  // Share the atmosphere, but keep the probe's cloud rays independent of the live viewer.
  const probeEye = new THREE.Vector3();
  envMaterial.uniforms = { ...envMaterial.uniforms, uCloudCamPos: uVal(probeEye) };
  envMaterial.onBeforeRender = (_renderer, _scene, camera) => {
    camera.getWorldPosition(probeEye);
  };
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

/** The inputs the sky table is made from. */
interface SkyLutInputs {
  readonly uSunDir: { value: THREE.Vector3 };
  readonly uSunColor: { value: THREE.Color };
  readonly uZenith: { value: THREE.Color };
  readonly uHorizon: { value: THREE.Color };
  readonly uMieHalo: { value: number };
  readonly uAlpenglow: { value: number };
}

function copySkyInputs(inputs: SkyLutInputs, source: SkyLutInputs): void {
  inputs.uSunDir.value.copy(source.uSunDir.value);
  inputs.uSunColor.value.copy(source.uSunColor.value);
  inputs.uZenith.value.copy(source.uZenith.value);
  inputs.uHorizon.value.copy(source.uHorizon.value);
  inputs.uMieHalo.value = source.uMieHalo.value;
  inputs.uAlpenglow.value = source.uAlpenglow.value;
}

interface SkyLutUniformSource extends SkyLutInputs {
  readonly uSkyLut: { value: THREE.Texture | null };
}

function skyLutOpticalKey(u: SkyLutInputs): string {
  const s = u.uSunDir.value;
  const sc = u.uSunColor.value;
  const z = u.uZenith.value;
  const h = u.uHorizon.value;
  return `${s.x},${s.y},${s.z}|${sc.r},${sc.g},${sc.b}|${z.r},${z.g},${z.b}|${h.r},${h.g},${h.b}|${u.uMieHalo.value}|${u.uAlpenglow.value}`;
}

/** Writes the four fog vectors read from the last column of the sky table. */
function writeFogVectors(texels: Uint16Array, aerial: AshfoxAerialUniforms): void {
  const vectors = [
    aerial.uAerialHorizonBase,
    aerial.uAerialHorizonRayleigh,
    aerial.uAerialHorizonMie,
    aerial.uAerialUpperRayleigh,
  ];
  vectors.forEach(({ value }, texel) => {
    const at = (channel: number) => THREE.DataUtils.fromHalfFloat(texels[texel * 4 + channel]!);
    value.set(at(0), at(1), at(2));
  });
}

const createSkyLutTarget = (): THREE.WebGLRenderTarget => {
  const target = new THREE.WebGLRenderTarget(SKY_LUT_ROWS, SKY_LUT_COLUMNS, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
    colorSpace: THREE.LinearSRGBColorSpace,
  });
  target.texture.name = 'ashfoxWorldSkyLut';
  return target;
};

/** The table's GPU side: two targets and the pass that draws one of them from a set of inputs. */
function createSkyLutPass(onLost: () => void, onDetach: () => void) {
  let targets: readonly THREE.WebGLRenderTarget[] = [];
  let lutScene: THREE.Scene | null = null;
  let lutCam: THREE.OrthographicCamera | null = null;
  let geo: THREE.PlaneGeometry | null = null;
  let lutMat: THREE.ShaderMaterial | null = null;
  let boundRenderer: THREE.WebGLRenderer | null = null;
  let boundGen = 0;
  // The pass's own inputs: the sky's are copied in, so a back set never changes what is shown.
  const inputs: SkyLutInputs = {
    uSunDir: uVal(new THREE.Vector3()),
    uSunColor: uVal(new THREE.Color()),
    uZenith: uVal(new THREE.Color()),
    uHorizon: uVal(new THREE.Color()),
    uMieHalo: uVal(0),
    uAlpenglow: uVal(0),
  };
  const detach = (): void => {
    onDetach();
    boundRenderer?.domElement?.removeEventListener('webglcontextlost', lose);
    boundRenderer = null;
    lutMat?.dispose();
    lutMat = null;
    for (const target of targets) target.dispose();
    targets = [];
    lutScene = null;
    lutCam = null;
    geo?.dispose();
    geo = null;
  };
  // Release the old context's handles before Three initializes its new WebGL state.
  const lose = (): void => {
    detach();
    onLost();
  };
  const ensure = (renderer: THREE.WebGLRenderer): void => {
    const gen = getSkyBakeGeneration(renderer);
    if (boundRenderer !== renderer || boundGen !== gen) {
      detach();
      boundRenderer = renderer;
      boundGen = gen;
      renderer.domElement?.addEventListener('webglcontextlost', lose);
    }
    if (lutScene) return;
    targets = [createSkyLutTarget(), createSkyLutTarget()];
    geo = new THREE.PlaneGeometry(2, 2);
    lutMat = createSkyLutMaterial({ ...inputs });
    const quad = new THREE.Mesh(geo, lutMat);
    quad.frustumCulled = false;
    lutScene = new THREE.Scene();
    lutScene.add(quad);
    lutCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  };
  return {
    dispose: detach,
    target: (set: number): THREE.WebGLRenderTarget => targets[set]!,
    /** True when `renderer` or its context is not the one the targets were drawn with. */
    moved: (renderer: THREE.WebGLRenderer): boolean =>
      boundRenderer !== renderer || boundGen !== getSkyBakeGeneration(renderer),
    get lost(): boolean {
      return boundRenderer !== null && getSkyBakeGeneration(boundRenderer) !== boundGen;
    },
    draw(renderer: THREE.WebGLRenderer, source: SkyLutInputs, set: number): void {
      ensure(renderer);
      copySkyInputs(inputs, source);
      withRenderState(renderer, () => {
        renderer.autoClear = false;
        renderer.setRenderTarget(targets[set]!);
        renderer.render(lutScene!, lutCam!);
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
    },
  };
}

/** A stage that waits for the fog row of its table. */
interface SkyLutWait {
  readonly key: string;
  readonly texels: Uint16Array;
  readonly commit: () => void;
  state: 'waiting' | 'arrived' | 'lost';
}

interface SkyLutStage {
  readonly source: SkyLutInputs;
  readonly commit: () => void;
}

/** One table under way at a time; of the stages asked for meanwhile the newest follows it. */
function createSkyLatch() {
  let waiting: SkyLutWait | null = null;
  let later: SkyLutStage | null = null;
  const cancel = (): void => {
    waiting = null;
    later = null;
  };
  return {
    cancel,
    get busy(): boolean {
      return waiting !== null;
    },
    hold(next: SkyLutStage): void {
      later = next;
    },
    start(key: string, texels: Uint16Array, read: Promise<unknown>, commit: () => void): void {
      const started: SkyLutWait = { key, texels, commit, state: 'waiting' };
      waiting = started;
      read.then(
        () => (started.state = 'arrived'),
        () => (started.state = 'lost'),
      );
    },
    /** The targets under way are gone; the stage still has to be applied. */
    lose(): void {
      if (waiting) waiting = { ...waiting, state: 'lost' };
    },
    /** The table whose row is no longer waited for, and the stage to start after it. */
    take(): { readonly done: SkyLutWait; readonly next: SkyLutStage | null } | null {
      const done = waiting;
      if (!done || done.state === 'waiting') return null;
      const next = later;
      cancel();
      return { done, next };
    },
    /** Ends the wait and hands back the newest stage asked for. */
    drop(): (() => void) | undefined {
      const commit = later?.commit ?? waiting?.commit;
      cancel();
      return commit;
    },
  };
}

/**
 * Sky table by elevation in two sets. The front set is what the frame shows; a stage whose sky
 * differs is drawn into the back set and takes effect, whole, once its fog row can be read without
 * waiting. Re-bakes only on input or stage change and on context restore.
 */
function createWorldSkyLut(
  skyU: SkyLutUniformSource,
  aerial: AshfoxAerialUniforms,
  onLost?: () => void,
) {
  let front = 0;
  let lastKey: string | null = null;
  // The front set's fog row, and the rain mist that greys it.
  const row = new Uint16Array(16);
  let rowKey: string | null = null;
  let mist = { rainHaze: 0, daylight: 1 };
  let fogDue = false;
  let contextDirty = false;
  const latch = createSkyLatch();
  const pass = createSkyLutPass(
    () => {
      contextDirty = true;
      lastKey = null;
      onLost?.();
    },
    () => {
      latch.lose();
      lastKey = null;
      rowKey = null;
    },
  );
  const bake = (renderer: THREE.WebGLRenderer, force = false): void => {
    const key = skyLutOpticalKey(skyU);
    if (force || pass.moved(renderer) || lastKey !== key) {
      pass.draw(renderer, skyU, front);
      lastKey = key;
      contextDirty = false;
    }
    skyU.uSkyLut.value = pass.target(front).texture;
  };
  const ensureBaked = (renderer: THREE.WebGLRenderer, force = false): void => {
    bake(renderer, force);
    if (!fogDue) return;
    fogDue = false;
    // Only a row that no table under way has delivered is read here, and that read waits.
    if (rowKey !== lastKey) {
      renderer.readRenderTargetPixels(pass.target(front), 0, SKY_LUT_COLUMNS - 1, 4, 1, row);
      rowKey = lastKey;
    }
    writeFogVectors(row, aerial);
    syncRainMistAerial(aerial, mist.rainHaze, mist.daylight);
  };
  /**
   * Runs `commit`, which writes `source` into the sky's inputs: at once when asked to or when the
   * table stays as it is, else when the back set's fog row has arrived.
   */
  const stage = (
    renderer: THREE.WebGLRenderer | undefined,
    next: SkyLutStage,
    atOnce: boolean,
  ): void => {
    if (!renderer) return next.commit();
    if (latch.busy && !atOnce) return latch.hold(next);
    latch.cancel();
    const key = skyLutOpticalKey(next.source);
    if (atOnce || lastKey === null || key === lastKey) return next.commit();
    pass.draw(renderer, next.source, 1 - front);
    const texels = new Uint16Array(16);
    const back = pass.target(1 - front);
    const row4 = SKY_LUT_COLUMNS - 1;
    const read = renderer.readRenderTargetPixelsAsync(back, 0, row4, 4, 1, texels);
    // Three leaves its pixel buffer bound while it waits, which fails the host's own reads.
    const gl = renderer.getContext() as WebGL2RenderingContext;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    latch.start(key, texels, read, next.commit);
  };
  return {
    get needsRestore(): boolean {
      return contextDirty || pass.lost;
    },
    ensureBaked,
    stage,
    /** Takes the back set into use if its row has arrived. True when a stage took effect. */
    settle(renderer: THREE.WebGLRenderer | undefined): boolean {
      const taken = latch.take();
      if (!taken) return false;
      const { done, next } = taken;
      if (done.state === 'arrived') {
        front = 1 - front;
        lastKey = done.key;
        row.set(done.texels);
        rowKey = done.key;
        skyU.uSkyLut.value = pass.target(front).texture;
      }
      done.commit();
      if (next) stage(renderer, next, false);
      return true;
    },
    /** Applies the newest stage asked for now, waiting for its row. */
    flush(): void {
      latch.drop()?.();
    },
    cancel: latch.cancel,
    /**
     * The fog colour is the sky's own, from the table's last row, greyed by rain mist. Without a
     * renderer it is read at the first draw of the sky.
     */
    setFog(rainHaze: number, daylight: number, renderer?: THREE.WebGLRenderer): void {
      mist = { rainHaze, daylight };
      fogDue = true;
      if (renderer) ensureBaked(renderer);
    },
    invalidate: (): void => {
      lastKey = null;
    },
    dispose(): void {
      latch.cancel();
      pass.dispose();
      skyU.uSkyLut.value = null;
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
const NIGHT_FOG_SCALE = 0.001;
const DAY_AMBIENT_CHROMATICITY_MIX = 0.55;

const colorLuma = (c: THREE.Color): number => 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
const normalizeByLuma = (c: THREE.Color, weight = 1): THREE.Color => {
  if (weight <= 0) return c;
  const l = colorLuma(c);
  if (l <= 1e-4) return c;
  if (weight === 1) return c.setRGB(c.r / l, c.g / l, c.b / l);
  return c.multiplyScalar(1 + (1 / l - 1) * weight);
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

function updateWaterLight(
  water: Pick<AshfoxWorldWaterEnv, 'skyColor' | 'horizonColor' | 'skyIrradiance' | 'sunColor'>,
  sky: Pick<SkyUniformMap, 'uZenith' | 'uHorizon'>,
  sun: THREE.Color,
  roomSky: THREE.Color,
  p: ReturnType<typeof computeWorldStageParams>,
): void {
  const scale = p.horizonDaylight + (1 - p.horizonDaylight) * p.nightWeight;
  water.skyColor.copy(sky.uZenith.value).multiplyScalar(scale);
  water.horizonColor.copy(sky.uHorizon.value).multiplyScalar(scale);
  water.skyIrradiance
    .copy(water.horizonColor)
    .lerp(water.skyColor, 0.5)
    .multiplyScalar(p.horizonDaylight)
    .lerp(roomSky, p.nightWeight);
  water.sunColor.copy(sun).multiplyScalar(p.waterKeyScale);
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

const uVal = <T>(value: T): { value: T } => ({ value });

export function createAerialUniforms(t: AtmoTuningSpec): AshfoxAerialUniforms {
  const sunDir = new THREE.Vector3(0.45, 0.78, -0.42).normalize();
  // No air until a stage is applied: the fog colour comes from that stage's sky table.
  const a: AshfoxAerialUniforms = {
    uAerialHorizonBase: uVal(new THREE.Vector3()),
    uAerialHorizonRayleigh: uVal(new THREE.Vector3()),
    uAerialHorizonMie: uVal(new THREE.Vector3()),
    uAerialUpperRayleigh: uVal(new THREE.Vector3()),
    uAerialSunDir: uVal(sunDir),
    uAerialFogDensity: uVal(0),
    uAerialHeightFalloff: uVal(t.defaultFogHeightFalloff),
    uAerialRefY: uVal(0),
    uAerialMistAltitude: uVal(0),
    uAerialMistDensity: uVal(0),
    uCameraSubterraneanFactor: uVal(0),
    uAshfoxUnderwater: uVal(0),
    uAshfoxUnderwaterDensity: uVal(0),
    uAshfoxUnderwaterTint: uVal(new THREE.Vector3(...WORLD_WATER_TUNING.underwaterTint)),
  };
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
          name !== 'uCloudCamPos' &&
          name !== 'uCloudWindSpeed' &&
          name !== 'uAerialFogDensity' &&
          name !== 'uAerialHeightFalloff' &&
          name !== 'uAerialRefY' &&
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

const applySkyFrameUniforms = (f: SkyFrameState, rain: number, daylight: number): void => {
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
  );
};

const updateStageHemiAndSun = (
  lamps: ReturnType<typeof createLampHazeUniforms>,
  hemi: THREE.HemisphereLight,
  skyZenith: THREE.Color,
  skyHaze: THREE.Color,
  skyBounceColor: THREE.Color,
  neutralFill: THREE.Color,
  nightSkyFill: THREE.Color,
  nightBounceFill: THREE.Color,
  fillColor: THREE.Color,
  resolved: ResolvedWorldAtmoStage,
  p: ReturnType<typeof computeWorldStageParams>,
  tuning: AtmoTuningSpec,
): void => {
  const skyRayleighWeight = p.sun.daylight * (1 - p.rainHaze * 0.85) * 0.72;
  hemi.color
    .copy(skyZenith)
    .lerp(skyBounceColor, tuning.hemiSkyBounceMix)
    .lerp(RAYLEIGH_SKY_CHROMATICITY, skyRayleighWeight);
  if (resolved.stage === 'noon') {
    applyAmbientChromaticity(
      hemi.color,
      resolved.ambientRgb,
      tuning.fallbackAmbientRgb,
      p.sun.daylight * (1 - p.rainHaze) * DAY_AMBIENT_CHROMATICITY_MIX,
    );
  }
  hemi.color
    .lerp(
      fillColor.setRGB(...resolved.ambientRgb),
      p.sun.daylight * p.rainHaze * DAY_AMBIENT_CHROMATICITY_MIX,
    )
    .lerp(nightSkyFill, p.nightness * tuning.nightHemiSkyMix);
  normalizeByLuma(hemi.color, p.sun.daylight);
  hemi.groundColor
    .copy(lamps.uAshfoxRoomAlbedo.value)
    .lerp(
      fillColor.copy(skyHaze).multiplyScalar(SKY_GROUND_SCALE),
      tuning.hemiGroundFogMix * (1 - p.sun.daylight * (1 - p.rainHaze)),
    )
    .lerp(
      fillColor.set(tuning.hemiGroundWarmHex).lerp(neutralFill, tuning.hemiGroundWarmWhiteMix),
      p.sun.daylight * tuning.hemiGroundDayMix,
    )
    .lerp(nightBounceFill, p.nightness * tuning.nightHemiBounceMix);
  if (p.nightWeight > 0) {
    const night = ART_DIRECTION_STAGES.night;
    const sky = skyBounceColor.clone();
    const ground = new THREE.Color(...night.groundIrradiance);
    setSrgbBytes(fillColor, resolved.groundBounceRgb);
    ground
      .multiply(fillColor)
      .multiplyScalar(1 / colorLuma(new THREE.Color(...night.skyIrradiance)));
    normalizeByLuma(sky);
    hemi.color.lerp(sky, p.nightWeight);
    hemi.groundColor.lerp(ground, p.nightWeight);
  }
  hemi.intensity = p.hemiIntensity;
  lamps.uAshfoxRoomSky.value.copy(hemi.color).multiplyScalar(hemi.intensity);
};

const syncRainMistAerial = (
  aerial: AshfoxAerialUniforms,
  rainHaze: number,
  horizonDaylight: number,
): void => {
  if (rainHaze <= 0) return;
  const mistMix = rainHaze * (0.78 + 0.14 * (1 - horizonDaylight));
  const minLuma = nightStormHorizonLuma(rainHaze, horizonDaylight);
  blendRainMistInto(aerial.uAerialHorizonBase.value, mistMix, minLuma, true, horizonDaylight);
  blendRainMistInto(aerial.uAerialHorizonRayleigh.value, mistMix, 0, false, horizonDaylight);
  blendRainMistInto(aerial.uAerialUpperRayleigh.value, mistMix, 0, false, horizonDaylight);
  aerial.uAerialHorizonMie.value.multiplyScalar(1 - 0.72 * rainHaze);
};

const syncFogAndClear = (
  fog: THREE.FogExp2 | null,
  haze: THREE.Color,
  gradeMie: THREE.Vector3,
  fogDensity: number,
  horizonDaylight: number,
  rainHaze: number,
): THREE.FogExp2 => {
  const fogMul = NIGHT_FOG_SCALE + (1 - NIGHT_FOG_SCALE) * horizonDaylight;
  gradeMie.set(haze.r * fogMul, haze.g * fogMul, haze.b * fogMul);
  if (rainHaze > 0) {
    blendRainMistInto(
      gradeMie,
      rainHaze * (0.48 + 0.34 * (1 - horizonDaylight)),
      nightStormHorizonLuma(rainHaze, horizonDaylight),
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
  readonly uCloudSunLo: { value: THREE.Vector3 };
  readonly uCloudSunMid: { value: THREE.Vector3 };
  readonly uCloudSunHi: { value: THREE.Vector3 };
  readonly uCloudSunVis: { value: THREE.Vector3 };
}

const syncSkyPrecomputed = (skyU: SkyPrecomputedUniforms): void => {
  const s = skyU.uSunDir.value;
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
    readonly uGround: { value: THREE.Color };
  },
  skyBounceColor: THREE.Color,
  groundBounceColor: THREE.Color,
  fn: () => T,
): T => {
  const [sTime, sRain] = [skyU.uTime.value, skyU.uRainHaze.value];
  const [sZen, sGnd] = [skyU.uZenith.value.clone(), skyU.uGround.value.clone()];
  const [sLo, sMid, sHi, sVis] = [
    skyU.uCloudSunLo.value.clone(),
    skyU.uCloudSunMid.value.clone(),
    skyU.uCloudSunHi.value.clone(),
    skyU.uCloudSunVis.value.clone(),
  ];
  try {
    skyU.uTime.value = skyU.uRainHaze.value = 0;
    skyU.uZenith.value.lerp(skyBounceColor, 0.35);
    skyU.uGround.value.lerp(groundBounceColor, 0.45);
    syncSkyPrecomputed(skyU);
    return fn();
  } finally {
    skyU.uTime.value = sTime;
    skyU.uRainHaze.value = sRain;
    skyU.uZenith.value.copy(sZen);
    skyU.uGround.value.copy(sGnd);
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
  tier: LookQualityTier,
): void => {
  aerial.uAerialFogDensity.value = fogDensity;
  aerial.uAerialHeightFalloff.value = fogHeightFalloff;
  aerial.uAerialRefY.value = typeof seaLevel === 'number' ? seaLevel : 0;
  aerial.uAerialMistAltitude.value = mistAlt;
  aerial.uAerialMistDensity.value = mistDensity;
  syncLampHazeUniforms(lampHaze, fogDensity, mistDensity, rain, daylight);
  syncCloudVolumeUniforms(cloudVol, null, rain, tier);
};

const createWetTuningUniforms = (wTune: WetnessTuningSpec) => ({
  uAshfoxWetTuning: uVal(
    new THREE.Vector4(
      wTune.porosityDarkening,
      wTune.roughnessDrop,
      wTune.wetRoughnessFloor,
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
  readonly cameraSpawn?: { readonly camera?: ResolvedCamera };
  readonly worldState?: AshfoxWorldStateMeta;
}

export const sceneExposure = (root: THREE.Object3D | null) => {
  const meta = root?.userData.worldMeta as WorldAtmoMeta | undefined;
  const base = meta?.cameraSpawn?.camera?.exposure.targetEv ?? meta?.atmosphere?.exposureEv;
  return base === undefined || !root ? base : base + (getWorldLighting(root)?.rooms.ev ?? 0);
};

const createSkyPrecomputedUniforms = () => ({
  uSkyLut: uVal<THREE.Texture | null>(null),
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

/** Everything a stage comes to, with nothing changed yet. */
const resolveStageLook = (
  meta: WorldAtmoMeta | undefined,
  tuning: AtmoTuningSpec,
  nightSkyFill: THREE.Color,
  plain?: AshfoxWorldTimeStage,
  weatherMult = 1,
) => {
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
  const tintedSun = new THREE.Color(p.sun.sunHex);
  if (p.nightness > tuning.nightKeyTintThreshold)
    tintedSun.lerp(nightSkyFill, p.nightness * tuning.nightKeyTintMix);
  // The sky integrates the solar spectrum even while the moon lights surfaces.
  normalizeByLuma(tintedSun, p.sun.daylight);
  const sky: SkyLutInputs = {
    uSunDir: uVal(new THREE.Vector3(...p.sun.sunDir).normalize()),
    uSunColor: uVal(tintedSun.clone().multiplyScalar(p.skySunScale)),
    uZenith: uVal(new THREE.Color(resolved.skyColor).multiplyScalar(SKY_ZENITH_SCALE)),
    uHorizon: uVal(new THREE.Color(resolved.horizonColor)),
    uMieHalo: uVal(resolved.mieHalo),
    uAlpenglow: uVal(resolved.alpenglow),
  };
  if (p.nightWeight > 0) {
    const night = ART_DIRECTION_STAGES.night;
    const bounce = new THREE.Color(...resolved.skyBounceRgb).multiplyScalar(
      1 / tuning.refSkyBounceLuma,
    );
    sky.uZenith.value.lerp(
      new THREE.Color(...night.skyZenithRadiance).multiply(bounce),
      p.nightWeight,
    );
    sky.uHorizon.value.lerp(
      new THREE.Color(...night.skyHorizonRadiance).multiply(bounce),
      p.nightWeight,
    );
    if (resolved.sunElevationDeg < 0) {
      tintedSun
        .setRGB(...resolved.sunKeyRgb)
        .multiply(new THREE.Color(...night.directSpectralRatio));
      normalizeByLuma(tintedSun);
    }
  }
  return { meta, resolved, metaProfile, p, tintedSun, sky, weatherMult };
};

const isStageBreak = (
  applied: { readonly stage: string | undefined; readonly weatherMult: number } | null,
  stage: string | undefined,
  weatherMult: number,
): boolean => applied?.stage !== stage || applied?.weatherMult !== weatherMult;

interface WorldAtmosphereOptions {
  readonly tuning?: AtmoTuningSpec;
  readonly waterTuning?: WaterTuningSpec;
  readonly wetnessTuning?: WetnessTuningSpec;
  readonly wetnessController?: WetnessController;
  readonly startSky?: (
    sky: THREE.Mesh,
    clouds: THREE.Material[],
    fill: THREE.HemisphereLight,
  ) => void;
  readonly quality?: LookQualityTier;
}

export function createAshfoxWorldAtmosphere(
  scene: THREE.Scene,
  renderer?: THREE.WebGLRenderer,
  options?: WorldAtmosphereOptions,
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
    uRainHaze: uVal(0),
    uAerialFogDensity: uVal(tuning.fallbackFogDensity),
    uAerialHeightFalloff: aerial.uAerialHeightFalloff,
    uAerialRefY: aerial.uAerialRefY,
    uAshfoxUnderwater: aerial.uAshfoxUnderwater,
    uAshfoxUnderwaterTint: aerial.uAshfoxUnderwaterTint,
    ...createSkyPrecomputedUniforms(),
  };
  let envContextDirty = false;
  const skyLut = createWorldSkyLut(skyU, aerial, () => {
    clearEnvBake(true);
    envContextDirty = true;
  });
  // Fresh private materials per mount; the first disposed mount anchors the live runtime's programs.
  const dome = createSkyDome(skyU, tuning.skyRadius, (drawing) => skyLut.ensureBaked(drawing));
  const { sky, material: skyMat, envMaterial: envSkyMat } = dome;
  let lastMainCam: THREE.Camera | null = null;
  bindSkyCameras(dome, scene, (cam) => (lastMainCam = cam));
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
  const lightBake = { uAshfoxStageLightScale: uVal(1) };
  const materials = createWorldMaterialStore(worldMaterialAerial, wetnessUniforms, lightBake);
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
  const waterLight = {
    sunDir: lightDir,
    sunColor: new THREE.Color(),
    skyColor: new THREE.Color(tuning.fallbackSkyColor),
    horizonColor: new THREE.Color(tuning.fallbackHorizonColor),
    skyIrradiance: new THREE.Color('#91b9e4'),
  };
  const gradeMie = new THREE.Vector3(1, 1, 1);
  const skyBounceColor = new THREE.Color('#70a0ff');
  const groundBounceColor = lampHazeUniforms.uAshfoxRoomAlbedo.value;
  let stageDaylight = 1;
  let applied: { readonly stage: string | undefined; readonly weatherMult: number } | null = null;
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
  const syncExposure = (): void => {
    const ev = sceneExposure(worldRoot);
    if (renderer && ev !== undefined) renderer.toneMappingExposure = 2 ** ev;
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
      lightDir,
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
    const key = envBakeKey(envSkyMat.uniforms, skyBounceColor, groundBounceColor);
    if (canReuseEnvBake(force, !stale, lastBakedKey === key, envRT)) {
      pendingBake = false;
      return;
    }
    envRT?.dispose();
    envRT = null;
    envRT = bakeEnvSceneWithPool(
      renderer,
      sky.geometry,
      envSkyMat,
      tuning.skyRadius,
      skyU,
      skyBounceColor,
      groundBounceColor,
      () => skyLut.ensureBaked(renderer),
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
    syncWorldFloraSunDir(root, lightDir, meshes);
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
    at = resolveStageLook(readMeta(), tuning, nightSkyFill),
  ): { readonly resolved: ResolvedWorldAtmoStage; readonly schedule: ResolvedLightSchedule } => {
    const { meta, resolved, metaProfile, p, sky } = at;
    const { sun } = p;
    applied = { stage: resolved.stage, weatherMult: at.weatherMult };
    sunDir.copy(sky.uSunDir.value);
    lightDir.set(sun.lightDir[0], sun.lightDir[1], sun.lightDir[2]).normalize();
    copySkyInputs(skyU, sky);
    skyU.uHaze.value.set(resolved.fogColor);
    skyU.uCloudCover.value = resolved.cloudCoverage;
    skyU.uCloudAltitude.value = resolved.cloudAltitude;
    skyU.uCloudDensity.value = resolved.cloudDensity;
    skyU.uCloudContrast.value = resolved.cloudContrast;
    aerial.uAerialSunDir.value.copy(sunDir);
    stageDaylight = p.horizonDaylight;
    skyBounceColor.setRGB(...p.skyBounceNorm);
    setSrgbBytes(groundBounceColor, resolved.groundBounceRgb);
    sunColor.copy(at.tintedSun);
    sunIntensity = sun.sunIntensity;
    lightBake.uAshfoxStageLightScale.value = sun.stageLightScale;
    updateStageHemiAndSun(
      lampHazeUniforms,
      hemi,
      skyU.uZenith.value,
      skyU.uHaze.value,
      skyBounceColor,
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
    updateWaterLight(waterLight, skyU, sunColor, lampHazeUniforms.uAshfoxRoomSky.value, p);
    skyU.uGround.value
      .copy(skyU.uHaze.value)
      .multiplyScalar(SKY_GROUND_SCALE)
      .lerp(groundBounceColor, p.groundBounceMix);
    skyU.uRainHaze.value = p.rainHaze;
    skyU.uAerialFogDensity.value = resolveDryFogDensity(resolved, metaProfile);
    syncSkyPrecomputed(skyU);
    skyLut.setFog(p.rainHaze, p.horizonDaylight, renderer);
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
      tier,
    );
    sceneUd.__ashfoxStage = resolved.stage;
    sceneUd.__ashfoxAtmosphereProfile = metaProfile;
    fog = syncFogAndClear(
      fog,
      skyU.uHaze.value,
      gradeMie,
      p.fogDensity,
      p.horizonDaylight,
      p.rainHaze,
    );
    if (attached && enabled && renderer) {
      renderer.setClearColor(fog.color, 1);
      skyLut.ensureBaked(renderer);
    }
    if (worldRoot) syncWorldFloraSunDir(worldRoot, lightDir);
    syncSunVisibility();
    return { resolved, schedule: roomSchedule(p, lampHazeUniforms, sunColor, lightDir) };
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
      savedState = null;
    }
  };

  const scheduleBake = (force = false): void => {
    if (force) skyLut.flush();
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
    const at = resolveStageLook(readMeta(), tuning, nightSkyFill, plain, weatherMult);
    const commit = (): void => {
      const { resolved, schedule } = applyStage(at);
      syncLightingSchedule(worldRoot, plain ? plain.stage : resolved.stage, schedule);
      materials.syncEmissive();
      if (bake) scheduleBake(false);
    };
    // A break reads at once: a bake, another stage or weather, or no frames to take the row in.
    const broken = bake || !enabled || isStageBreak(applied, at.resolved.stage, weatherMult);
    skyLut.stage(renderer, { source: at.sky, commit }, broken);
  };

  const syncWaterCloudEnv = createWaterCloudEnvSync(skyU, cloudVolumeUniforms, sunVisUniforms);

  const api: AshfoxWorldAtmosphere = {
    attach(root, camera) {
      worldRoot = root;
      resolveSunVis(true);
      getWorldLighting(root)?.attachPointShadows(scene);
      fog = null;
      clearEnvBake(true);
      skyLut.cancel();
      const { resolved: initial, schedule } = applyStage();
      if (readMeta()?.worldState) syncLightingSchedule(root, initial.stage, schedule);
      applyInitialWeather(initial, wetness, wetnessUniforms);
      if (camera) ensureCsm(camera);
      prepareMeshes(root);
      attached = true;
      if (enabled) applyEnabled();
      anchorCloudPrograms(renderer, sky, skyMat.uniforms, (mesh, clouds) =>
        options?.startSky?.(mesh, clouds, hemi),
      );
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
      if (!attached || !enabled) return false;
      const took = skyLut.settle(renderer);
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
      if (worldRoot) getWorldLighting(worldRoot)?.update(camera, delta, lampHazeUniforms);
      syncExposure();
      dome.expose(renderer);
      skyU.uTime.advance(delta);
      if (ownsWetness && delta > 0) wetness.update(delta);
      syncWetnessUniforms(wetnessUniforms, wetness);
      if (!camera) return took;
      resolveCameraWorldPosition(camera, skyFrame.cam);
      applySkyFrameUniforms(skyFrame, wetness.getState().rainIntensity, stageDaylight);
      ensureCsm(camera);
      if (csm) {
        cascades.update(csm, camera);
        csmProjection.copy(camera.projectionMatrix);
      }
      syncSunVisibility();
      return took;
    },
    updateStill(camera) {
      if (!attached || !enabled) return;
      skyLut.flush();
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
    setShoreMap: ({ texture, bounds, range }) => {
      wetnessUniforms.uAshfoxShoreMap.value = texture;
      wetnessUniforms.uAshfoxShoreBounds.value.copy(bounds);
      wetnessUniforms.uAshfoxShoreRange.value.copy(range);
    },
    syncWetness: () => syncWetnessUniforms(wetnessUniforms, wetness),
    getWetnessUniforms: () => wetnessUniforms,
    getWaterEnv: () => {
      const wet = wetness.getState();
      return {
        ...waterLight,
        aerial: attached && enabled ? aerial : null,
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
      anchorMainSkyProgram(renderer, lastMainCam, sky.geometry, skyMat.uniforms, scene);
      this.detach();
      shore.dispose();
      group.removeFromParent();
      dome.dispose();
    },
  };
  return api;
}
