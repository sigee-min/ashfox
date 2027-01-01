import * as THREE from 'three';
import {
  createRegionalPrograms,
  disposeWorldPassMaterial,
  verifyWorldPrograms,
} from './regionalPrograms';
import { WORLD_ATMO_TUNING } from '../../spec/atmo';
import { threeAdapter, withRenderState, type ThreeSkyEnvironmentBaker } from './adapter';
import {
  createSkyMapMaterial,
  createSkyMapTargets,
  type SkyBakeLease,
  createSkyDome,
  createSkyDomeMaterial,
  createSkyMaterial,
} from './worldSkyCloud';
import { parseGlslSections } from './glslSections';
import { type SkyLutInputs, copySkyInputs, resolveStageLook } from './worldAtmoStage';
import { type AshfoxAerialUniforms, syncRainMistAerial } from './worldAtmoUniforms';

type SkyUniformMap = THREE.ShaderMaterial['uniforms'];

/** Elevations of the sky table: 64 stay within 0.23 display codes, and 32 to 256 give nearly the same. */
const SKY_LUT_ROWS = 64;
/** Three columns of sky terms, one of the sun disc, and one of what a stage reads once. */
const SKY_LUT_COLUMNS = 5;
const SKY_RING_SAMPLES = 24;
const SKY_STAGE_WIDTH = 4 + SKY_RING_SAMPLES;
/** View and sun samples differ from the 384 × 48 reference by at most 0.15 display codes. */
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
vec3 stageValue(int which) {
  // Integrate the disc-free sky over projected solid angle. The two sides
  // of the solar meridian have identical phase, so a half ring suffices.
  if (which >= 4) {
    float mu = (float(which) - 3.5) / ${SKY_RING_SAMPLES}.0;
    if (mu >= 1.0) return vec3(0.0);
    mat3 terms = stageTerms(mu);
    vec3 sun = vec3(length(uSunDir.xz), uSunDir.y, 0.0);
    float h = sqrt(1.0 - mu * mu);
    vec3 sum = vec3(0.0);
    for (int j = 0; j < ${SKY_RING_SAMPLES}; j++) {
      float phi = (float(j) + 0.5) * (3.141592653589793 / ${SKY_RING_SAMPLES}.0);
      vec3 d = vec3(h * cos(phi), mu, h * sin(phi));
      sum += ashfoxSkyFromTerms(d, sun, uSunColor, uAlpenglow, terms);
    }
    return sum * (2.0 * mu / ${SKY_RING_SAMPLES}.0);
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
  readonly studios: Map<string, StudioSky>;
  activeMaps: number;
  idleMap?: ReturnType<typeof createSkyMapTargets>;
  refs: number;
  generation: number;
  disposed: boolean;
  lutMat: THREE.ShaderMaterial | null;
  envSkyMat: THREE.ShaderMaterial | null;
  skyMat: THREE.ShaderMaterial | null;
  mapMat: THREE.ShaderMaterial | null;
  envBaker: ThreeSkyEnvironmentBaker | null;
  readonly canvas: HTMLCanvasElement | undefined;
  readonly onContextLost: () => void;
}
/** Strictly live-runtime-owned pools, deleted immediately on last runtime.dispose(). */
const LIVE_SKY_BAKE_POOLS = new WeakMap<THREE.WebGLRenderer, RendererSkyBakePool>();
function disposeSkyBakePoolIdle(pool: RendererSkyBakePool): void {
  for (const entry of pool.studios.values()) disposeStudioSky(entry);
  pool.studios.clear();
  pool.idleMap?.dispose();
  pool.idleMap = undefined;
  releaseSkyPrograms(pool);
}

function releaseSkyPrograms(pool: RendererSkyBakePool) {
  if (pool.lutMat) disposeWorldPassMaterial(pool.lutMat);
  pool.lutMat = null;
  if (pool.envSkyMat) disposeWorldPassMaterial(pool.envSkyMat);
  pool.envSkyMat = null;
  if (pool.skyMat) disposeWorldPassMaterial(pool.skyMat);
  pool.skyMat = null;
  if (pool.mapMat) disposeWorldPassMaterial(pool.mapMat);
  pool.mapMat = null;
  pool.envBaker?.dispose();
  pool.envBaker = null;
}

/** Registers a live runtime as an owner of renderer-scoped sky program slots. */
export function registerSkyBakeOwner(renderer?: THREE.WebGLRenderer): () => void {
  if (!renderer) return () => {};
  let pool = LIVE_SKY_BAKE_POOLS.get(renderer);
  if (!pool) {
    const next: RendererSkyBakePool = {
      studios: new Map(),
      activeMaps: 0,
      refs: 0,
      generation: 0,
      disposed: false,
      lutMat: null,
      envSkyMat: null,
      skyMat: null,
      mapMat: null,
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
  slot: 'lutMat' | 'envSkyMat' | 'skyMat' | 'mapMat',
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

/** Both bakes precede the first visible sky. Start them before the post queue,
 * while the entry cover is still loading. Neither depends on the world uniforms. */
export function startSkyBakes(renderer: THREE.WebGLRenderer): THREE.Material[] {
  const pool = LIVE_SKY_BAKE_POOLS.get(renderer)!;
  const into = new THREE.WebGLRenderTarget(1, 1);
  const geometry = new THREE.PlaneGeometry(2, 2);
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera();
  try {
    return withRenderState(renderer, () => {
      renderer.setRenderTarget(into);
      anchorSkyProgram(renderer, 'lutMat', geometry, {}, createSkyLutMaterial, scene, camera);
      anchorSkyProgram(renderer, 'envSkyMat', geometry, {}, createSkyMaterial, scene, camera);
      // Both filter programs depend on the cube layout, not the baked pixels.
      pool.envBaker ??= threeAdapter().materialHooks.createSkyEnvironmentBaker(renderer);
      return [pool.lutMat!, pool.envSkyMat!, ...pool.envBaker.prepare()];
    });
  } finally {
    geometry.dispose();
    into.dispose();
  }
}

function bakeEnvSceneWithPool(
  renderer: THREE.WebGLRenderer,
  geometry: THREE.BufferGeometry,
  skyMat: THREE.ShaderMaterial,
  skyRadius: number,
): THREE.WebGLRenderTarget {
  const envScene = new THREE.Scene();
  const envSky = new THREE.Mesh(geometry, skyMat);
  envSky.scale.setScalar(10 / skyRadius);
  envScene.add(envSky);
  // Context restoration may have released the anchored program since attach.
  envScene.onBeforeRender = (drawing, scene, camera) => {
    anchorSkyProgram(
      drawing,
      'envSkyMat',
      geometry,
      skyMat.uniforms,
      createSkyMaterial,
      scene,
      camera,
    );
    const anchor = LIVE_SKY_BAKE_POOLS.get(drawing)?.envSkyMat;
    if (anchor) verifyWorldPrograms(drawing, [anchor]);
  };
  const lease = acquireSkyEnvBaker(renderer);
  try {
    return lease.value.bake(envScene);
  } finally {
    lease.release();
  }
}

/** Keep both display variants and the sky bake warm for the next mount. */
function anchorSkyPrograms(
  renderer: THREE.WebGLRenderer | undefined,
  geometry: THREE.BufferGeometry,
  scene: THREE.Scene,
  camera?: THREE.Camera,
) {
  if (!renderer) return [];
  const pool = LIVE_SKY_BAKE_POOLS.get(renderer);
  if (!pool || pool.skyMat) return [];
  const uniforms = {};
  anchorSkyProgram(
    renderer,
    'skyMat',
    geometry,
    uniforms,
    createSkyDomeMaterial,
    scene,
    camera ?? new THREE.PerspectiveCamera(),
    true,
  );
  const into = new THREE.WebGLRenderTarget(1, 1, {
    type: THREE.HalfFloatType,
  });
  const [bare, flat] = [new THREE.Scene(), new THREE.OrthographicCamera()];
  withRenderState(renderer, () => {
    renderer.setRenderTarget(into);
    anchorSkyProgram(renderer, 'envSkyMat', geometry, uniforms, createSkyMaterial, bare, flat);
    anchorSkyProgram(renderer, 'mapMat', geometry, uniforms, createSkyMapMaterial, bare, flat);
  });
  into.dispose();
  return [pool.skyMat!, pool.envSkyMat!, pool.mapMat!];
}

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

interface SkyLutUniformSource extends SkyLutInputs {
  readonly uSkyScale: { value: number };
  readonly uSkyMean: { value: THREE.Color };
  readonly uSkyLut: { value: THREE.Texture | null };
}
function skyLutOpticalKey(u: SkyLutInputs): string {
  const s = u.uSunDir.value;
  const sc = u.uSunColor.value;
  const z = u.uZenith.value;
  const h = u.uHorizon.value;
  return `${s.x},${s.y},${s.z}|${sc.r},${sc.g},${sc.b}|${z.r},${z.g},${z.b}|${h.r},${h.g},${h.b}|${u.uMieHalo.value}|${u.uAlpenglow.value}|${u.uPlanet.value}`;
}

/** Writes the four fog vectors read from the last column of the sky table. */
function writeFogVectors(
  texels: Uint16Array,
  aerial: AshfoxAerialUniforms,
  sky: SkyLutUniformSource,
): void {
  const mean = sky.uSkyMean.value.setScalar(0);
  for (let i = 4; i < SKY_STAGE_WIDTH; i++) {
    mean.r += THREE.DataUtils.fromHalfFloat(texels[4 * i]!);
    mean.g += THREE.DataUtils.fromHalfFloat(texels[4 * i + 1]!);
    mean.b += THREE.DataUtils.fromHalfFloat(texels[4 * i + 2]!);
  }
  mean.multiplyScalar(1 / (SKY_STAGE_WIDTH - 4));
  const y = 0.2126 * mean.r + 0.7152 * mean.g + 0.0722 * mean.b;
  const scale = y > 0 ? sky.uSunColor.value.r / y : 1;
  sky.uSkyScale.value = scale;
  mean.multiplyScalar(scale);
  const vectors = [
    aerial.uAerialHorizonBase,
    aerial.uAerialHorizonRayleigh,
    aerial.uAerialHorizonMie,
    aerial.uAerialUpperRayleigh,
  ];
  vectors.forEach(({ value }, texel) => {
    const at = (channel: number) => THREE.DataUtils.fromHalfFloat(texels[texel * 4 + channel]!);
    value.set(at(0), at(1), at(2)).multiplyScalar(scale);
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
function createSkyLutPass(onLost?: () => void, onDetach?: () => void) {
  let targets: readonly THREE.WebGLRenderTarget[] = [];
  let lutScene: THREE.Scene | null = null;
  let lutCam: THREE.OrthographicCamera | null = null;
  let geo: THREE.PlaneGeometry | null = null;
  let lutMat: THREE.ShaderMaterial | null = null;
  let boundRenderer: THREE.WebGLRenderer | null = null;
  let boundGen = 0;
  // The pass's own inputs: the sky's are copied in, so a back set never changes what is shown.
  const inputs = resolveStageLook(undefined, WORLD_ATMO_TUNING).sky;
  const detach = (): void => {
    onDetach?.();
    if (onLost) boundRenderer?.domElement?.removeEventListener('webglcontextlost', lose);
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
    onLost?.();
  };
  const ensure = (renderer: THREE.WebGLRenderer): void => {
    const gen = getSkyBakeGeneration(renderer);
    if (boundRenderer !== renderer || boundGen !== gen) {
      detach();
      boundRenderer = renderer;
      boundGen = gen;
      if (onLost) renderer.domElement?.addEventListener('webglcontextlost', lose);
    }
    if (lutScene) return;
    targets = [createSkyLutTarget()];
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
      if (set === 1 && !targets[1]) targets = [targets[0]!, createSkyLutTarget()];
      copySkyInputs(inputs, source);
      withRenderState(renderer, () => {
        renderer.autoClear = false;
        renderer.setRenderTarget(targets[set]!);
        anchorSkyProgram(
          renderer,
          'lutMat',
          geo!,
          lutMat!.uniforms,
          createSkyLutMaterial,
          lutScene!,
          lutCam!,
        );
        const anchor = LIVE_SKY_BAKE_POOLS.get(renderer)?.lutMat;
        if (anchor) verifyWorldPrograms(renderer, [anchor]);
        renderer.render(lutScene!, lutCam!);
      });
    },
  };
}

/** Queue the row without leaving a pixel buffer bound on the shared renderer. */
function readSkyRow(
  renderer: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget,
  row: Uint16Array,
) {
  const read = renderer.readRenderTargetPixelsAsync(
    target,
    0,
    SKY_LUT_COLUMNS - 1,
    SKY_STAGE_WIDTH,
    1,
    row,
  );
  const gl = renderer.getContext() as WebGL2RenderingContext;
  gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
  return read;
}

// A studio switch can overlap two live views. Only the last view returns its storage
// to the renderer. Its completed layers retain their frozen sky inputs.
function acquireSkyMap(pool?: RendererSkyBakePool) {
  const value = pool?.idleMap ?? createSkyMapTargets(SKY_LUT_ROWS, SKY_LUT_COLUMNS);
  if (!pool) return { value, release: value.dispose };
  pool.idleMap = undefined;
  pool.activeMaps++;
  return {
    value,
    release() {
      if (--pool.activeMaps === 0 && !pool.disposed) pool.idleMap = value;
      else value.dispose();
    },
  };
}

interface StudioSky {
  readonly pass: ReturnType<typeof createSkyLutPass>;
  readonly row: Uint16Array;
  readonly life: AbortController;
  refs: number;
  ready: boolean;
  pending?: Promise<void>;
  environment?: THREE.WebGLRenderTarget;
}
function disposeStudioSky(entry: StudioSky) {
  entry.life.abort();
  entry.pass.dispose();
  entry.environment?.dispose();
}
function trimStudioSkies(pool: RendererSkyBakePool) {
  for (const [key, entry] of pool.studios) {
    // Active views pin their textures. Keep at most three looks when the renderer is idle.
    if (entry.refs || (entry.ready && pool.studios.size <= 3)) continue;
    pool.studios.delete(key);
    disposeStudioSky(entry);
  }
}

function acquireStudioSky(renderer: THREE.WebGLRenderer, key: string): SkyBakeLease<StudioSky> {
  const pool = LIVE_SKY_BAKE_POOLS.get(renderer)!;
  const value = pool.studios.get(key) ?? {
    pass: createSkyLutPass(),
    row: new Uint16Array(4 * SKY_STAGE_WIDTH),
    life: new AbortController(),
    refs: 0,
    ready: false,
  };
  pool.studios.delete(key);
  pool.studios.set(key, value);
  value.refs++;
  return {
    value,
    release() {
      value.refs--;
      trimStudioSkies(pool);
    },
  };
}

function readStillSkyRow(
  renderer: THREE.WebGLRenderer,
  target: THREE.WebGLRenderTarget,
  row: Uint16Array,
) {
  renderer.readRenderTargetPixels(target, 0, SKY_LUT_COLUMNS - 1, SKY_STAGE_WIDTH, 1, row);
}

function studioSkyBinding(sky: SkyLutUniformSource) {
  let key: string | undefined;
  let lease: SkyBakeLease<StudioSky> | undefined;
  const release = () => {
    lease?.release();
    lease = undefined;
  };
  return {
    release,
    attach(root: THREE.Object3D) {
      release();
      key = studioSkyKeys.get(root);
    },
    get bound() {
      return key !== undefined;
    },
    get value() {
      return lease?.value;
    },
    bind(renderer: THREE.WebGLRenderer) {
      if (!lease || lease.value.life.signal.aborted) {
        release();
        lease = acquireStudioSky(renderer, key!);
      }
      const entry = lease.value;
      if (!entry.ready) {
        entry.pass.draw(renderer, sky, 0);
        readStillSkyRow(renderer, entry.pass.target(0), entry.row);
        entry.ready = true;
      }
      sky.uSkyLut.value = entry.pass.target(0).texture;
    },
  };
}

const studioSkyKeys = new WeakMap<THREE.Object3D, string>();
async function prepareStudioSky(
  renderer: THREE.WebGLRenderer,
  root: THREE.Object3D,
  signal: AbortSignal,
  borrow: (run: () => void) => Promise<void>,
) {
  signal.throwIfAborted();
  const lease = acquireStudioSky(renderer, studioSkyKeys.get(root)!);
  const entry = lease.value;
  const release = () => lease.release();
  signal.addEventListener('abort', release, { once: true });
  try {
    if (!entry.ready) entry.pending ??= warmStudioSky(renderer, root, entry, borrow);
    await entry.pending;
    signal.throwIfAborted();
    entry.life.signal.throwIfAborted();
    return lease;
  } catch (error) {
    if (!signal.aborted) release();
    throw error;
  } finally {
    signal.removeEventListener('abort', release);
  }
}

async function warmStudioSky(
  renderer: THREE.WebGLRenderer,
  root: THREE.Object3D,
  entry: StudioSky,
  borrow: (run: () => void) => Promise<void>,
) {
  const signal = entry.life.signal;
  const scene = new THREE.Scene();
  const programs = createRegionalPrograms(renderer, scene, signal);
  try {
    await borrow(() => {
      signal.throwIfAborted();
      programs.track(startSkyBakes(renderer));
      const geometry = new THREE.PlaneGeometry();
      programs.track(anchorSkyPrograms(renderer, geometry, scene));
      geometry.dispose();
    });
    try {
      await programs.linked();
    } catch (error) {
      const pool = LIVE_SKY_BAKE_POOLS.get(renderer);
      if (pool && !signal.aborted) releaseSkyPrograms(pool);
      throw error;
    }
    let read: Promise<unknown> | undefined;
    await borrow(() => {
      signal.throwIfAborted();
      const { sky } = resolveStageLook(root.userData.worldMeta, WORLD_ATMO_TUNING);
      entry.pass.draw(renderer, sky, 0);
      read = readSkyRow(renderer, entry.pass.target(0), entry.row);
    });
    await read;
    signal.throwIfAborted();
    entry.ready = true;
  } finally {
    programs.dispose();
  }
}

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
    stage(
      renderer: THREE.WebGLRenderer | undefined,
      next: SkyLutStage,
      atOnce: boolean,
      pass: ReturnType<typeof createSkyLutPass>,
      front: number,
      lastKey: string | null,
    ) {
      if (!renderer) return next.commit();
      if (waiting && !atOnce) {
        later = next;
        return;
      }
      cancel();
      const key = skyLutOpticalKey(next.source);
      if (atOnce || lastKey === null || key === lastKey) return next.commit();
      pass.draw(renderer, next.source, 1 - front);
      const texels = new Uint16Array(4 * SKY_STAGE_WIDTH);
      const read = readSkyRow(renderer, pass.target(1 - front), texels);
      const { commit } = next;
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
    take(): {
      readonly done: SkyLutWait;
      readonly next: SkyLutStage | null;
    } | null {
      const done = waiting;
      if (!done || done.state === 'waiting') return null;
      const next = later;
      cancel();
      return { done, next };
    },
    /** Ends the wait and hands back the newest stage asked for. */
    flush(adopt: (key: string) => void) {
      const stage = later ?? waiting;
      if (waiting && waiting.state !== 'lost' && !later) adopt(waiting.key);
      cancel();
      stage?.commit();
    },
  };
}

// Show the front table until the back fog row is ready. Context restore invalidates both.
function createWorldSkyLut(
  skyU: SkyLutUniformSource,
  aerial: AshfoxAerialUniforms,
  onLost?: () => void,
) {
  let front = 0;
  let lastKey: string | null = null;
  // The front set's fog row, and the rain mist that greys it.
  const row = new Uint16Array(4 * SKY_STAGE_WIDTH);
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
  const studio = studioSkyBinding(skyU);
  const bake = (renderer: THREE.WebGLRenderer): void => {
    if (studio.bound) {
      studio.bind(renderer);
      return;
    }
    const key = skyLutOpticalKey(skyU);
    if (pass.moved(renderer) || lastKey !== key) {
      pass.draw(renderer, skyU, front);
      lastKey = key;
      contextDirty = false;
    }
    skyU.uSkyLut.value = pass.target(front).texture;
  };
  const ensureBaked = (renderer: THREE.WebGLRenderer): void => {
    bake(renderer);
    if (!fogDue) return;
    fogDue = false;
    if (studio.value) row.set(studio.value.row);
    else if (rowKey !== lastKey) {
      readStillSkyRow(renderer, pass.target(front), row);
      rowKey = lastKey;
    }
    writeFogVectors(row, aerial, skyU);
    syncRainMistAerial(aerial, mist.rainHaze, mist.daylight);
  };
  // Commit unchanged or forced inputs immediately and other inputs with the back fog row.
  const stage = (
    renderer: THREE.WebGLRenderer | undefined,
    next: SkyLutStage,
    atOnce: boolean,
  ): void => {
    latch.stage(renderer, next, atOnce, pass, front, lastKey);
  };
  return {
    attach: studio.attach,
    acquireMap(renderer: THREE.WebGLRenderer) {
      return acquireSkyMap(studio.value ? LIVE_SKY_BAKE_POOLS.get(renderer) : undefined);
    },
    get studio() {
      return studio.value;
    },
    async prepare(renderer: THREE.WebGLRenderer) {
      bake(renderer);
      const key = lastKey;
      await readSkyRow(renderer, pass.target(front), row);
      if (key !== lastKey || pass.moved(renderer))
        throw new Error('Sky changed during preparation');
      rowKey = key;
      ensureBaked(renderer);
    },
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
      // A still may overtake its asynchronous row. Read the table already submitted.
      latch.flush((key) => {
        front = 1 - front;
        lastKey = key;
      });
    },
    cancel: latch.cancel,
    // Without a renderer, read the fog row and apply rain mist on the first sky draw.
    setFog(rainHaze: number, daylight: number, renderer?: THREE.WebGLRenderer): void {
      mist = { rainHaze, daylight };
      fogDue = true;
      if (renderer) ensureBaked(renderer);
    },
    dispose(): void {
      latch.cancel();
      studio.release();
      pass.dispose();
      skyU.uSkyLut.value = null;
      contextDirty = false;
    },
  };
}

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
          name !== 'uSkyLut' &&
          name !== 'uCloudWindSpeed' &&
          name !== 'uAerialFogDensity' &&
          name !== 'uAerialHeightFalloff' &&
          name !== 'uAerialRefY' &&
          name !== 'uCloudSunVis',
      )
      .map(([name, { value }]) => [
        name,
        value instanceof THREE.Color || value instanceof THREE.Vector3 ? value.toArray() : value,
      ]),
    ['skyBounce', skyBounce.toArray()],
    ['groundBounce', groundBounce.toArray()],
  ]);

function createAtmosphereLighting(
  renderer: THREE.WebGLRenderer | undefined,
  lut: ReturnType<typeof createWorldSkyLut>,
  dome: ReturnType<typeof createSkyDome>,
  radius: number,
  bounce: THREE.Color,
  ground: THREE.Color,
) {
  let target: THREE.WebGLRenderTarget | undefined;
  let generation = 0;
  let lastKey: string | undefined;
  const clear = () => {
    if (!lut.studio) target?.dispose();
    target = undefined;
    lastKey = undefined;
  };
  const bake = (force = false) => {
    if (!renderer) return;
    lut.ensureBaked(renderer);
    const studio = lut.studio;
    const key = studio ? undefined : envBakeKey(dome.inputs, bounce, ground);
    if (!force && target && generation === getSkyBakeGeneration(renderer) && key === lastKey)
      return;
    const next =
      studio?.environment ??
      bakeEnvSceneWithPool(renderer, dome.sky.geometry, dome.envMaterial, radius);
    clear();
    target = next;
    if (studio) studio.environment = target;
    generation = getSkyBakeGeneration(renderer);
    lastKey = key;
  };
  return {
    clear,
    bake,
    get texture() {
      return target?.texture;
    },
    get stale() {
      return lut.needsRestore || generation !== getSkyBakeGeneration(renderer);
    },
  };
}

export { anchorSkyPrograms, studioSkyKeys, prepareStudioSky };
export { createWorldSkyLut, createAtmosphereLighting };
