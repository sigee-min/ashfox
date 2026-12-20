import * as THREE from 'three';
import {
  createPointShadowSchedule,
  pointShadowFaceMask,
  type PointShadowLight,
} from '../../spec/pointShadows';
import { threeAdapter, type ThreePointShadowCaster } from './adapter';
import { createPointCasterIndex } from './shadowCasters';

interface MutablePointShadowLight {
  position: [number, number, number];
  radius: number;
}

interface LightShapeBuffer {
  readonly pair: [MutablePointShadowLight, MutablePointShadowLight];
  stored: 0 | 1;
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

const isRendererContextLost = (renderer: THREE.WebGLRenderer): boolean => {
  const gl = typeof renderer.getContext === 'function' ? renderer.getContext() : null;
  return Boolean(gl && typeof gl.isContextLost === 'function' && gl.isContextLost());
};

const resetPointShadowState = (
  active: Map<number, THREE.PointLight>,
  pooledSlots: Iterable<THREE.PointLight>,
  schedule: ReturnType<typeof createPointShadowSchedule>,
  faceRenderer: { releaseCube(light: THREE.PointLight): void },
  shapeBuffers: Map<number, LightShapeBuffer>,
  activeShapes: Map<number, unknown>,
  index: ReturnType<typeof createPointCasterIndex>,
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

const createContextTracker = (onInvalidate: () => void) => {
  let canvas: EventTarget | undefined;
  let lost = false;
  const onLost = (): void => {
    lost = true;
    onInvalidate();
  };
  const onRestored = (): void => {
    lost = false;
    onInvalidate();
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
    isLost: (renderer: THREE.WebGLRenderer): boolean => lost || isRendererContextLost(renderer),
    dispose(): void {
      canvas?.removeEventListener('webglcontextlost', onLost);
      canvas?.removeEventListener('webglcontextrestored', onRestored);
      canvas = undefined;
    },
  };
};

export function createWorldPointShadows(budget: number) {
  const schedule = createPointShadowSchedule();
  const index = createPointCasterIndex();
  const active = new Map<number, THREE.PointLight>();
  const pooledSlots = new Set<THREE.PointLight>();
  const shapeBuffers = new Map<number, LightShapeBuffer>();
  const activeShapes = new Map<number, PointShadowLight>();
  const staticCasters: ThreePointShadowCaster[] = [];
  const dynamicCasters: ThreePointShadowCaster[] = [];
  const combinedCasters: ThreePointShadowCaster[] = [];
  const scratchPos = new THREE.Vector3();
  const faceRenderer = threeAdapter().renderer.createPointShadowRenderer();
  const faceBudget = Math.max(0, Math.floor(budget));
  let frame = 0;
  let renderedFrame = -1;
  let submittedInFrame = 0;
  let detach: (() => void) | undefined;
  let attachedScene: THREE.Scene | undefined;
  const ctxTracker = createContextTracker(() => {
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
    submittedInFrame = 0;
  });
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
    const remainingBudget = Math.max(0, faceBudget - submittedInFrame);
    for (const job of schedule.plan(frame, remainingBudget)) {
      submittedInFrame++;
      const light = active.get(job.light)!;
      const shape = activeShapes.get(job.light)!;
      const faceBit = 1 << job.face;
      staticCasters.length = 0;
      dynamicCasters.length = 0;
      for (const entry of casters) {
        if (!(pointShadowFaceMask(shape, entry.bounds) & faceBit)) continue;
        if (entry.dynamic) dynamicCasters.push(entry.caster);
        else staticCasters.push(entry.caster);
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
        combinedCasters.length = 0;
        for (let i = 0; i < staticCasters.length; i++) combinedCasters.push(staticCasters[i]!);
        for (let i = 0; i < dynamicCasters.length; i++) combinedCasters.push(dynamicCasters[i]!);
        faceRenderer.renderDynamicFace(renderer, light, job.face, combinedCasters, camera, true);
      }
      schedule.complete(job, frame);
    }
    for (const [id, light] of active) {
      light.shadow.intensity = schedule.fade(id, frame);
    }
    renderedFrame = frame;
  }
  return {
    registerSlot(light: THREE.PointLight) {
      pooledSlots.add(light);
    },
    advance() {
      frame++;
      submittedInFrame = 0;
    },
    select(light: THREE.PointLight, casts: boolean) {
      // Managed world lights never enter Three's six-face refresh path.
      light.shadow.autoUpdate = false;
      light.shadow.needsUpdate = false;
      if (!pooledSlots.has(light)) light.castShadow = casts;
      if (casts) {
        if (!active.has(light.id)) {
          active.set(light.id, light);
          light.shadow.intensity = 0;
        }
      } else {
        retire(light);
      }
    },
    replaceSource(light: THREE.PointLight) {
      retire(light);
    },
    renderShadows,
    attach(scene: THREE.Scene) {
      if (attachedScene === scene) return;
      detach?.();
      attachedScene = scene;
      detach = attachPointShadowSceneHook(scene, renderShadows);
    },
    dispose() {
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
      combinedCasters.length = 0;
      faceRenderer.dispose();
    },
  };
}
