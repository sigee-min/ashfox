import * as THREE from 'three';
import { computeWorldFrustumPlanes } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { createViewportHost } from '../../../packages/render-core/src/viewer/viewportHost.ts';
import { loadWorldRuntime, renderSceneWithLayers } from './scene.js';

/** Non-interactive world backdrop rendered through the shared Flyweight ViewportHost. */
export const mountWorldBackdrop = async (host, src, options = {}) => {
  const swaySeconds = options.swaySeconds ?? 70;
  const swayRange = options.swayRange ?? 0.18;
  const distance = options.distance ?? 0.3;
  const elevation = options.elevation ?? 0.5;
  const baseAzimuth = options.azimuth ?? 2.3;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 4000);
  const abort = new AbortController();
  let azimuth = baseAzimuth;
  let elapsed = 0;
  let world = null;
  let runtime = null;
  let disposed = false;
  let ready = false;
  let shadowFrames = 0;
  let target = new THREE.Vector3();
  let worldSize = 0;

  const place = () => {
    const r = worldSize * distance;
    const horiz = r * Math.cos(elevation);
    camera.position.set(
      Math.sin(azimuth) * horiz,
      target.y + r * Math.sin(elevation),
      Math.cos(azimuth) * horiz,
    );
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
  };
  const vp = createViewportHost(host, {
    isBackdrop: true,
    prepend: true,
    ariaHidden: true,
    clearAlpha: 1,
    pixelRatio: 0.75,
    shadowEnabled: true,
    shadowAutoUpdate: false,
    minIntervalMs: 1000 / 30,
    canDraw: () => ready && !reduced.matches,
    onResize: (w, h) => {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    onFrame: (delta, renderer) => {
      if (!ready || !world) return;
      if (delta > 0) {
        elapsed += delta;
        azimuth = baseAzimuth + Math.sin((elapsed * Math.PI * 2) / swaySeconds) * swayRange;
      }
      if (shadowFrames++ % 30 === 0) renderer.shadowMap.needsUpdate = true;
      place();
      world.update(delta, camera);
      if (!world.render(camera)) renderSceneWithLayers(scene, camera, renderer);
    },
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    abort.abort();
    vp.dispose();
    runtime?.dispose();
    runtime = world = null;
  };

  try {
    ({ runtime, world } = await loadWorldRuntime({
      scene,
      renderer: vp.renderer,
      camera,
      src,
      signal: abort.signal,
      structures: options.structures,
    }));
    if (disposed) return null;
    const spawnTarget = world.root.userData.worldMeta?.cameraSpawn?.target;
    if (!Array.isArray(spawnTarget) || spawnTarget.length < 3) {
      dispose();
      throw new Error(`World manifest ${src} is missing required cameraSpawn.target`);
    }
    const frustum = computeWorldFrustumPlanes(world.root);
    camera.near = frustum.near;
    camera.far = frustum.far;
    worldSize = frustum.size;
    target.set(spawnTarget[0], spawnTarget[1], spawnTarget[2]);
    const { w, h } = vp.getSize();
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    place();
    await world.streamAround(camera);
    if (disposed) return null;
    world.attachAtmosphere(vp.renderer, camera);
    ready = true;
    vp.renderNow(0);
    host.dataset.ready = 'true';
    return { dispose };
  } catch (error) {
    dispose();
    if (error?.name !== 'AbortError') host.dataset.failed = 'true';
    if (/missing required cameraSpawn/.test(error?.message || '')) throw error;
    return null;
  }
};
