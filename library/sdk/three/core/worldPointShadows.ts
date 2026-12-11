import * as THREE from 'three';
import {
  createPointShadowSchedule,
  pointShadowFaceMask,
  type PointShadowLight,
} from '../../spec/pointShadows';
import { threeAdapter } from './adapter';
import { createPointCasterIndex } from './shadowCasters';

function pointLightShape(light: THREE.PointLight): PointShadowLight {
  return {
    position: light.getWorldPosition(new THREE.Vector3()).toArray(),
    radius: light.distance,
  };
}

function releasePointCube(light: THREE.PointLight): void {
  light.shadow.dispose();
  light.shadow.map = null;
  light.shadow.mapPass = null;
  light.shadow.intensity = 0;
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

export function createWorldPointShadows(budget: number) {
  const schedule = createPointShadowSchedule();
  const index = createPointCasterIndex();
  const active = new Map<number, THREE.PointLight>();
  const faceRenderer = threeAdapter().renderer.createPointShadowRenderer();
  let frame = 0;
  let renderedFrame = -1;
  const freshSources = new Set<number>();
  const baseIntensity = new Map<number, number>();
  let detach: (() => void) | undefined;
  let attachedScene: THREE.Scene | undefined;
  function retire(light: THREE.PointLight): void {
    if (!active.delete(light.id)) return;
    schedule.deactivate(light.id);
    releasePointCube(light);
    if (!active.size) index.clear();
  }
  function renderShadows(
    renderer: THREE.WebGLRenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
  ): void {
    if (
      renderedFrame === frame ||
      !active.size ||
      !renderer.shadowMap.enabled ||
      (!renderer.shadowMap.autoUpdate && !renderer.shadowMap.needsUpdate)
    )
      return;
    scene.updateMatrixWorld();
    const shapes = new Map<number, PointShadowLight>();
    for (const [id, light] of active) {
      const shape = pointLightShape(light);
      shapes.set(id, shape);
      if (schedule.activate(id, shape, frame)) releasePointCube(light);
      if (!light.shadow.map) faceRenderer.prepareCube(renderer, light);
    }
    const casters = [
      ...index.collect(scene, camera, (previous, next) =>
        schedule.invalidate(previous, next, frame),
      ),
    ];
    for (const job of schedule.plan(frame, budget)) {
      const light = active.get(job.light)!;
      const shape = shapes.get(job.light)!;
      const faceCasters = casters.filter(
        ({ bounds }) => pointShadowFaceMask(shape, bounds) & (1 << job.face),
      );
      faceRenderer.renderFace(
        renderer,
        light,
        job.face,
        faceCasters.map(({ caster }) => caster),
        camera,
      );
      schedule.complete(job);
    }
    for (const [id, light] of active) {
      const fade = schedule.fade(id);
      light.shadow.intensity = fade;
      if (freshSources.has(id)) {
        light.intensity = (baseIntensity.get(id) ?? 0) * fade;
        if (fade === 1) freshSources.delete(id);
      }
    }
    renderedFrame = frame;
  }
  return {
    advance() {
      frame++;
    },
    select(light: THREE.PointLight, casts: boolean) {
      // Managed world lights never enter Three's six-face refresh path.
      light.shadow.autoUpdate = false;
      light.shadow.needsUpdate = false;
      light.castShadow = casts;
      if (casts) {
        active.set(light.id, light);
        baseIntensity.set(light.id, light.intensity);
      } else {
        retire(light);
        freshSources.delete(light.id);
        baseIntensity.delete(light.id);
      }
    },
    replaceSource(light: THREE.PointLight) {
      retire(light);
      freshSources.add(light.id);
    },
    renderShadows,
    attach(scene: THREE.Scene) {
      if (attachedScene === scene) return;
      detach?.();
      attachedScene = scene;
      detach = attachPointShadowSceneHook(scene, renderShadows);
    },
    dispose() {
      detach?.();
      for (const light of active.values()) retire(light);
      index.clear();
      freshSources.clear();
      baseIntensity.clear();
      faceRenderer.dispose();
    },
  };
}
