import * as THREE from 'three';
import { compileWorldPass, disposeWorldPassMaterial } from './regionalPrograms';
import {
  createPointShadowSchedule,
  POINT_SHADOW_FADE_FRAMES,
  pointShadowFaceMask,
  type PointShadowLight,
} from '../../spec/pointShadows';
import { threeAdapter, type ThreePointShadowCaster } from './adapter';
import { resolveTargetFramebuffer, withRenderPassState } from './depthSurface/index';
import { appendPointCaster, pointSources } from './regionalCasters';
import { createShadowCasterIndex, isShadowCaster } from './shadowCasters';

interface MutablePointShadowLight {
  position: [number, number, number];
  radius: number;
}

interface LightShapeBuffer {
  readonly pair: [MutablePointShadowLight, MutablePointShadowLight];
  stored: 0 | 1;
  step?: number;
}

function writePointLightShape(
  light: THREE.PointLight,
  target: MutablePointShadowLight,
  scratchPos: THREE.Vector3,
): PointShadowLight {
  light.getWorldPosition(scratchPos);
  target.position[0] = scratchPos.x;
  target.position[1] = scratchPos.y;
  target.position[2] = scratchPos.z;
  target.radius = light.distance;
  return target;
}

function activatePointShape(
  schedule: ReturnType<typeof createPointShadowSchedule>,
  id: number,
  light: THREE.PointLight,
  buffer: LightShapeBuffer,
  scratchPos: THREE.Vector3,
  frame: number,
): { readonly shape: PointShadowLight; readonly reassigned: boolean } {
  const nextIndex: 0 | 1 = buffer.stored === 0 ? 1 : 0;
  const shape = writePointLightShape(light, buffer.pair[nextIndex], scratchPos);
  const reassigned = schedule.activate(id, shape, frame);
  if (reassigned) buffer.stored = nextIndex;
  return { shape, reassigned };
}

type PointShadowSceneHook = (
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
) => void;
const pointShadowSceneHooks = new WeakMap<
  THREE.Scene,
  {
    readonly original: THREE.Scene['onBeforeRender'];
    readonly hook: THREE.Scene['onBeforeRender'];
    readonly listeners: Set<PointShadowSceneHook>;
  }
>();

function attachPointShadowSceneHook(
  scene: THREE.Scene,
  listener: PointShadowSceneHook,
): () => void {
  let entry = pointShadowSceneHooks.get(scene);
  if (!entry) {
    const original = scene.onBeforeRender;
    const listeners = new Set<PointShadowSceneHook>();
    const hook: THREE.Scene['onBeforeRender'] = function (this: THREE.Scene, ...args) {
      original.apply(this, args);
      for (const render of listeners) render(args[0], scene, args[2]);
    };
    entry = { original, hook, listeners };
    pointShadowSceneHooks.set(scene, entry);
    scene.onBeforeRender = hook;
  }
  entry.listeners.add(listener);
  return () => {
    entry.listeners.delete(listener);
    if (entry.listeners.size) return;
    if (scene.onBeforeRender === entry.hook) scene.onBeforeRender = entry.original;
    pointShadowSceneHooks.delete(scene);
  };
}

const canvasTargetOf = (renderer: THREE.WebGLRenderer): EventTarget | undefined => {
  const dom = (renderer as { domElement?: unknown }).domElement;
  return dom && typeof (dom as EventTarget).addEventListener === 'function'
    ? (dom as EventTarget)
    : undefined;
};

const resetPointShadowState = (
  active: Map<number, THREE.PointLight>,
  pooledSlots: Iterable<THREE.PointLight>,
  schedule: ReturnType<typeof createPointShadowSchedule>,
  faceRenderer: { releaseCube(light: THREE.PointLight): void },
  shapeBuffers: Map<number, LightShapeBuffer>,
  activeShapes: Map<number, unknown>,
  index: ReturnType<typeof createShadowCasterIndex>,
): void => {
  for (const light of active.values()) {
    schedule.deactivate(light.id);
    faceRenderer.releaseCube(light);
  }
  for (const light of pooledSlots) faceRenderer.releaseCube(light);
  shapeBuffers.clear();
  activeShapes.clear();
  index.clear();
};

const pointObjIds = new WeakMap<object, number>();
let nextPointObjId = 1;
const pointObjId = (value: object): number => {
  let id = pointObjIds.get(value);
  if (id === undefined) {
    id = nextPointObjId++;
    pointObjIds.set(value, id);
  }
  return id;
};

const clearWarmLight = (
  renderer: THREE.WebGLRenderer | null,
  mat: THREE.MeshDistanceMaterial | null,
): void => {
  if (renderer && mat && renderer.properties.has(mat)) {
    delete (renderer.properties.get(mat) as { light?: THREE.PointLight }).light;
  }
};

const createContextTracker = (onInvalidate: () => void) => {
  let canvas: EventTarget | undefined;
  let lastGl: unknown;
  let lost = false;
  let gen = 0;
  const bump = (): void => {
    gen += 1;
    onInvalidate();
  };
  const onLost = (): void => {
    lost = true;
    bump();
  };
  const onRestored = (): void => {
    lost = false;
    bump();
  };
  return {
    bind(renderer: THREE.WebGLRenderer): void {
      const next = canvasTargetOf(renderer);
      if (next === canvas) return;
      canvas?.removeEventListener('webglcontextlost', onLost);
      canvas?.removeEventListener('webglcontextrestored', onRestored);
      canvas = next;
      canvas?.addEventListener('webglcontextlost', onLost);
      canvas?.addEventListener('webglcontextrestored', onRestored);
    },
    gen: (): number => gen,
    isLost(renderer: THREE.WebGLRenderer): boolean {
      const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
      const glLost = Boolean(gl && typeof gl.isContextLost === 'function' && gl.isContextLost());
      if (glLost) {
        if (!lost || (lastGl !== undefined && gl !== lastGl)) bump();
        lost = true;
        lastGl = gl;
        return true;
      }
      if (lost || (lastGl !== undefined && gl !== lastGl)) {
        lost = false;
        lastGl = gl;
        bump();
        return false;
      }
      lastGl = gl;
      return false;
    },
    dispose(): void {
      canvas?.removeEventListener('webglcontextlost', onLost);
      canvas?.removeEventListener('webglcontextrestored', onRestored);
      canvas = undefined;
      lastGl = undefined;
    },
  };
};

function collectWarmPointCasters(
  scene: THREE.Scene,
  warmMat: THREE.MeshDistanceMaterial,
  fallbackGeo: () => THREE.BoxGeometry,
): THREE.Scene {
  const warmScene = new THREE.Scene();
  const seen = new Set<string>();
  scene.traverse((obj) => {
    const m = obj as THREE.Mesh;
    if (!m.isMesh || !m.castShadow || !m.geometry) return;
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    for (const sm of mats) {
      const key = `${m.geometry.uuid}|${sm?.side ?? 0}|${sm?.alphaTest ?? 0}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const clone = new THREE.Mesh(m.geometry, warmMat);
      clone.frustumCulled = false;
      warmScene.add(clone);
    }
  });
  if (seen.size === 0) {
    const casterMesh = new THREE.Mesh(fallbackGeo(), warmMat);
    casterMesh.frustumCulled = false;
    warmScene.add(casterMesh);
  }
  return warmScene;
}

function withPointWarmPassState<T>(
  renderer: THREE.WebGLRenderer,
  cube: THREE.WebGLCubeRenderTarget,
  fn: () => T,
): T {
  return withRenderPassState(renderer, () => {
    const shadowAuto = renderer.shadowMap.autoUpdate;
    const shadowNeeds = renderer.shadowMap.needsUpdate;
    const shadowType = renderer.shadowMap.type;
    try {
      renderer.autoClear = false;
      renderer.shadowMap.autoUpdate = false;
      renderer.shadowMap.needsUpdate = false;
      if (shadowType === THREE.PCFSoftShadowMap) {
        renderer.shadowMap.type = THREE.PCFShadowMap;
      }
      renderer.setRenderTarget(cube, 0);
      return fn();
    } finally {
      renderer.shadowMap.autoUpdate = shadowAuto;
      renderer.shadowMap.needsUpdate = shadowNeeds;
      renderer.shadowMap.type = shadowType;
    }
  });
}

function pickWarmPointLight(
  renderer: THREE.WebGLRenderer,
  faceRenderer: ReturnType<
    ReturnType<typeof threeAdapter>['renderer']['createPointShadowRenderer']
  >,
  pooledSlots: ReadonlySet<THREE.PointLight>,
  active: ReadonlyMap<number, THREE.PointLight>,
): THREE.PointLight | undefined {
  let light: THREE.PointLight | undefined;
  for (const slot of pooledSlots) {
    if (!slot.shadow.map) faceRenderer.prepareCube(renderer, slot);
    if (!light && slot.shadow.map instanceof THREE.WebGLCubeRenderTarget) light = slot;
  }
  if (light) return light;
  for (const act of active.values()) {
    if (act.shadow.map instanceof THREE.WebGLCubeRenderTarget) return act;
  }
  return undefined;
}

function pointWarmKey(
  ctxGen: number,
  scene: THREE.Scene,
  light: THREE.PointLight,
  cube: THREE.WebGLCubeRenderTarget,
  renderer: THREE.WebGLRenderer,
  revDepth: boolean,
): string {
  const normShadowType =
    renderer.shadowMap.type === THREE.PCFSoftShadowMap
      ? THREE.PCFShadowMap
      : renderer.shadowMap.type;
  return `${ctxGen}|${scene.uuid}|${light.id}|${pointObjId(cube)}|${normShadowType}|${revDepth}`;
}

function finishPointWarmSuccess(
  renderer: THREE.WebGLRenderer,
  warmScene: THREE.Scene,
  cube: THREE.WebGLCubeRenderTarget,
  shadowCam: THREE.Camera,
  isCurrent: () => boolean,
  clearIfCurrent: () => void,
): void {
  try {
    if (!isCurrent()) {
      clearIfCurrent();
      return;
    }
    withPointWarmPassState(renderer, cube, () => {
      renderer.render(warmScene, shadowCam);
    });
  } catch (err) {
    clearIfCurrent();
    throw err;
  } finally {
    warmScene.children.length = 0;
  }
}

function ensurePointWarmMaterial(
  existing: THREE.MeshDistanceMaterial | null,
  renderer: THREE.WebGLRenderer,
  light: THREE.PointLight,
): THREE.MeshDistanceMaterial {
  const mat =
    existing ??
    new THREE.MeshDistanceMaterial({
      colorWrite: false,
      depthWrite: false,
      side: THREE.BackSide,
    });
  (renderer.properties.get(mat) as { light: THREE.PointLight }).light = light;
  return mat;
}

function resolveWarmPointTarget(
  renderer: THREE.WebGLRenderer,
  faceRenderer: ReturnType<
    ReturnType<typeof threeAdapter>['renderer']['createPointShadowRenderer']
  >,
  pooledSlots: ReadonlySet<THREE.PointLight>,
  active: ReadonlyMap<number, THREE.PointLight>,
  isLiveOwner: (
    r: THREE.WebGLRenderer,
    l: THREE.PointLight,
    c: THREE.WebGLCubeRenderTarget,
  ) => boolean,
): { readonly light: THREE.PointLight; readonly cube: THREE.WebGLCubeRenderTarget } | null {
  const light = pickWarmPointLight(renderer, faceRenderer, pooledSlots, active);
  const cube = light?.shadow.map;
  if (!light || !(cube instanceof THREE.WebGLCubeRenderTarget)) return null;
  return isLiveOwner(renderer, light, cube) ? { light, cube } : null;
}

function createPointShadowPrewarm(
  faceRenderer: ReturnType<
    ReturnType<typeof threeAdapter>['renderer']['createPointShadowRenderer']
  >,
  pooledSlots: ReadonlySet<THREE.PointLight>,
  active: ReadonlyMap<number, THREE.PointLight>,
  ctxTracker: ReturnType<typeof createContextTracker>,
  getAttachedScene: () => THREE.Scene | undefined,
) {
  let promise: Promise<void> | null = null;
  let owner: THREE.WebGLRenderer | null = null;
  let activeKey = '';
  let activeLight: THREE.PointLight | null = null;
  let mat: THREE.MeshDistanceMaterial | null = null;
  let geo: THREE.BoxGeometry | null = null;
  let gen = 0;
  let disposed = false;

  const isLiveOwner = (
    renderer: THREE.WebGLRenderer,
    light: THREE.PointLight,
    cube: THREE.WebGLCubeRenderTarget,
  ): boolean =>
    (pooledSlots.has(light) || active.get(light.id) === light) &&
    light.shadow.map === cube &&
    resolveTargetFramebuffer(renderer, cube, 0) !== null;

  const clearPending = (): void => {
    clearWarmLight(owner, mat);
    promise = null;
    owner = null;
    activeKey = '';
    activeLight = null;
  };

  const reset = (): void => {
    gen += 1;
    clearPending();
    if (mat) disposeWorldPassMaterial(mat);
    mat = null;
    geo?.dispose();
    geo = null;
  };

  const invalidateLight = (light: THREE.PointLight): void => {
    if (activeLight !== light) return;
    gen += 1;
    clearPending();
  };

  const prewarm = (renderer: THREE.WebGLRenderer, _camera: THREE.Camera): Promise<void> => {
    const scene = getAttachedScene();
    if (disposed || !scene || !renderer.shadowMap.enabled) return Promise.resolve();
    ctxTracker.bind(renderer);
    if (ctxTracker.isLost(renderer) || typeof renderer.compile !== 'function') {
      return Promise.resolve();
    }
    const target = resolveWarmPointTarget(renderer, faceRenderer, pooledSlots, active, isLiveOwner);
    if (!target) return Promise.resolve();
    const { light, cube } = target;
    const revDepth = renderer.state.buffers.depth.getReversed();
    const ctxGen = ctxTracker.gen();
    const key = pointWarmKey(ctxGen, scene, light, cube, renderer, revDepth);
    if (promise && owner === renderer && activeKey === key) return promise;
    const warmMat = (mat = ensurePointWarmMaterial(mat, renderer, light));
    const warmScene = collectWarmPointCasters(
      scene,
      warmMat,
      () => (geo ??= new THREE.BoxGeometry(1, 1, 1)),
    );
    const curGen = (gen += 1);
    promise = null;
    owner = renderer;
    activeKey = key;
    activeLight = light;
    const shadowCam = light.shadow.camera;
    Object.assign(shadowCam, { _reversedDepth: revDepth });
    const clearIfCurrent = (): void => {
      if (gen === curGen) clearPending();
    };
    const isActiveGen = (): boolean =>
      !disposed && gen === curGen && ctxTracker.gen() === ctxGen && !ctxTracker.isLost(renderer);
    const pending = withPointWarmPassState(renderer, cube, () =>
      compileWorldPass(renderer, warmScene, shadowCam),
    ).then(
      () =>
        finishPointWarmSuccess(
          renderer,
          warmScene,
          cube,
          shadowCam,
          () => isActiveGen() && isLiveOwner(renderer, light, cube),
          clearIfCurrent,
        ),
      (err: unknown) => {
        warmScene.children.length = 0;
        clearIfCurrent();
        if (isActiveGen()) throw err;
      },
    );
    promise = pending;
    return pending;
  };

  return {
    prewarm,
    invalidateLight,
    reset,
    dispose() {
      disposed = true;
      reset();
    },
  };
}

function setPointShadowPrewarmHook(
  prevScene: THREE.Scene | undefined,
  nextScene?: THREE.Scene,
  hook?: (renderer: THREE.WebGLRenderer, camera: THREE.Camera) => Promise<void>,
): void {
  if (prevScene) {
    delete (prevScene.userData as { __ashfoxPointShadowPrewarm?: unknown })
      .__ashfoxPointShadowPrewarm;
  }
  if (nextScene && hook) {
    (
      nextScene.userData as {
        __ashfoxPointShadowPrewarm?: (
          renderer: THREE.WebGLRenderer,
          camera: THREE.Camera,
        ) => Promise<void>;
      }
    ).__ashfoxPointShadowPrewarm = hook;
  }
}

/** Compiles the face programs of new casters before a lamp first shadows one. */
const compileNewCasters = (
  faceRenderer: ReturnType<
    ReturnType<typeof threeAdapter>['renderer']['createPointShadowRenderer']
  >,
  light: THREE.PointLight | undefined,
  renderer: THREE.WebGLRenderer,
  root: THREE.Object3D,
  camera: THREE.Camera,
): Set<THREE.Material> | undefined => {
  if (!light || !renderer.shadowMap.enabled) return;
  const casters: ThreePointShadowCaster[] = [];
  root.traverse((object) => {
    if (isShadowCaster(object)) casters.push(object);
  });
  if (casters.length === 0) return;
  if (!light.shadow.map) faceRenderer.prepareCube(renderer, light);
  return faceRenderer.compileCasters(renderer, light, casters, camera);
};

// A handover starts only on a complete cube. Initial activation keeps the scheduler's warmup.
function fadeShadow(light: THREE.PointLight, activation: number, step?: number) {
  light.shadow.intensity =
    !activation || step === undefined
      ? activation
      : THREE.MathUtils.clamp(light.shadow.intensity + step, 0, 1);
}

export function createWorldPointShadows(budget: number) {
  const schedule = createPointShadowSchedule();
  const index = createShadowCasterIndex('point');
  const active = new Map<number, THREE.PointLight>();
  const pooledSlots = new Set<THREE.PointLight>();
  const shapeBuffers = new Map<number, LightShapeBuffer>();
  const activeShapes = new Map<number, PointShadowLight>();
  const staticCasters: ThreePointShadowCaster[] = [];
  const dynamicCasters: ThreePointShadowCaster[] = [];
  const scratchPos = new THREE.Vector3();
  const faceRenderer = threeAdapter().renderer.createPointShadowRenderer();
  const faceBudget = Math.max(0, Math.floor(budget));
  let frame = 0;
  let renderedFrame = -1;
  let frameBudget = faceBudget;
  let remainingBudget = frameBudget;
  let fadeStart = frame;
  let detach: (() => void) | undefined;
  let attachedScene: THREE.Scene | undefined;
  let prewarmCtl: ReturnType<typeof createPointShadowPrewarm>;
  const ctxTracker = createContextTracker(() => {
    prewarmCtl.reset();
    resetPointShadowState(
      active,
      pooledSlots,
      schedule,
      faceRenderer,
      shapeBuffers,
      activeShapes,
      index,
    );
    renderedFrame = -1;
    remainingBudget = frameBudget;
  });
  prewarmCtl = createPointShadowPrewarm(
    faceRenderer,
    pooledSlots,
    active,
    ctxTracker,
    () => attachedScene,
  );
  const getShapeBuffer = (id: number): LightShapeBuffer => {
    let buffer = shapeBuffers.get(id);
    if (!buffer) {
      buffer = {
        pair: [
          { position: [0, 0, 0], radius: 0 },
          { position: [0, 0, 0], radius: 0 },
        ],
        stored: 0,
      };
      shapeBuffers.set(id, buffer);
    }
    return buffer;
  };
  function retire(light: THREE.PointLight): void {
    prewarmCtl.invalidateLight(light);
    if (!active.delete(light.id)) return;
    schedule.deactivate(light.id);
    light.shadow.intensity = 0;
    // Keep pooled cube targets allocated until teardown or real config change.
    if (!pooledSlots.has(light)) faceRenderer.releaseCube(light);
    if (!active.size) index.clear();
  }
  function renderShadows(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
  ): void {
    if (
      renderedFrame === frame ||
      !renderer.shadowMap.enabled ||
      (!renderer.shadowMap.autoUpdate && !renderer.shadowMap.needsUpdate)
    )
      return;
    ctxTracker.bind(renderer);
    if (ctxTracker.isLost(renderer)) return;
    // Pre-allocate pooled cube targets for every fixed shadow slot during setup/warmup
    // so mid-flight source activation performs zero FBO or texture allocations.
    for (const light of pooledSlots) {
      if (!light.shadow.map) faceRenderer.prepareCube(renderer, light);
    }
    if (!active.size) {
      renderedFrame = frame;
      return;
    }
    scene.updateMatrixWorld();
    activeShapes.clear();
    for (const [id, light] of active) {
      const { shape, reassigned } = activatePointShape(
        schedule,
        id,
        light,
        getShapeBuffer(id),
        scratchPos,
        frame,
      );
      activeShapes.set(id, shape);
      if (reassigned || !light.shadow.map) faceRenderer.prepareCube(renderer, light);
    }
    const casters = index.collect(scene, camera, (previous, next, kind) =>
      schedule.invalidate(previous, next, frame, kind),
    );
    for (const job of schedule.plan(frame, remainingBudget)) {
      remainingBudget--;
      const light = active.get(job.light)!;
      const shape = activeShapes.get(job.light)!;
      const faceBit = 1 << job.face;
      staticCasters.length = 0;
      dynamicCasters.length = 0;
      const source = pointSources.get(light.shadow.camera);
      for (const entry of casters) {
        if (!(pointShadowFaceMask(shape, entry.bounds) & faceBit)) continue;
        if (entry.dynamic) appendPointCaster(dynamicCasters, entry.caster, source);
        else appendPointCaster(staticCasters, entry.caster, source);
      }
      if (job.staticDirty) {
        faceRenderer.renderStaticFace(renderer, light, job.face, staticCasters, camera);
      }
      const copied = faceRenderer.copyStaticFace(renderer, light, job.face);
      if (copied) {
        if (dynamicCasters.length) {
          faceRenderer.renderDynamicFace(renderer, light, job.face, dynamicCasters, camera, false);
        }
      } else {
        for (let i = 0; i < dynamicCasters.length; i++) staticCasters.push(dynamicCasters[i]!);
        faceRenderer.renderDynamicFace(renderer, light, job.face, staticCasters, camera, true);
      }
      schedule.complete(job, fadeStart);
    }
    for (const [id, light] of active) {
      fadeShadow(light, schedule.fade(id, frame), getShapeBuffer(id).step);
    }
    renderedFrame = frame;
  }

  return {
    registerSlot(light: THREE.PointLight) {
      pooledSlots.add(light);
    },
    advance(still = false) {
      frame++;
      // Finish every face on the capture draw and keep the completed fade on subsequent updates.
      frameBudget = still ? Infinity : faceBudget;
      remainingBudget = frameBudget;
      fadeStart = still ? frame - POINT_SHADOW_FADE_FRAMES + 1 : frame;
    },
    select(light: THREE.PointLight, casts: boolean, step?: number) {
      // Managed world lights never enter Three's six-face refresh path.
      light.shadow.autoUpdate = false;
      light.shadow.needsUpdate = false;
      if (!pooledSlots.has(light)) light.castShadow = casts;
      if (!casts) return retire(light);
      getShapeBuffer(light.id).step = step;
      if (active.has(light.id)) return;
      active.set(light.id, light);
      light.shadow.intensity = 0;
    },
    replaceSource: retire,
    renderShadows,
    compile(renderer: THREE.WebGLRenderer, root: THREE.Object3D, camera: THREE.Camera) {
      const light = pooledSlots.values().next().value;
      return compileNewCasters(faceRenderer, light, renderer, root, camera);
    },
    attach(scene: THREE.Scene) {
      if (attachedScene === scene) return;
      detach?.();
      setPointShadowPrewarmHook(attachedScene, scene, prewarmCtl.prewarm);
      attachedScene = scene;
      detach = attachPointShadowSceneHook(scene, renderShadows);
    },
    dispose() {
      prewarmCtl.dispose();
      setPointShadowPrewarmHook(attachedScene);
      ctxTracker.dispose();
      detach?.();
      resetPointShadowState(
        active,
        pooledSlots,
        schedule,
        faceRenderer,
        shapeBuffers,
        activeShapes,
        index,
      );
      active.clear();
      pooledSlots.clear();
      staticCasters.length = 0;
      dynamicCasters.length = 0;
      faceRenderer.dispose();
    },
  };
}
