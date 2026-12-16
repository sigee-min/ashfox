import * as THREE from 'three';
import {
  computeWorldFrustumPlanes,
  createAshfoxRuntime,
} from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { loadGlbFromCache } from '../../../packages/render-core/src/glbCache.ts';
import { createViewportHost } from '../../../packages/render-core/src/viewer/viewportHost.ts';

/**
 * Non-interactive world backdrop rendered through the shared Flyweight ViewportHost:
 * yields while interactive scenes are active on screen and holds one frame under reduced motion.
 */
export const mountWorldBackdrop = async (host, src, options = {}) => {
  const swaySeconds = options.swaySeconds ?? 70;
  const swayRange = options.swayRange ?? 0.18;
  const distance = options.distance ?? 0.3;
  const elevation = options.elevation ?? 0.5;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const baseAzimuth = options.azimuth ?? 2.3;
  let azimuth = baseAzimuth;
  let elapsed = 0;
  let world = null;
  let disposed = false;
  let ready = false;
  let shadowFrames = 0;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 4000);
  let target = new THREE.Vector3();
  let worldSize = 0;

  const place = () => {
    const radius = worldSize * distance;
    camera.position.set(
      Math.sin(azimuth) * radius * Math.cos(elevation),
      target.y + radius * Math.sin(elevation),
      Math.cos(azimuth) * radius * Math.cos(elevation),
    );
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
  };

  const drawFrame = (delta, renderer) => {
    if (!ready || !world) return;
    if (delta > 0) {
      elapsed += delta;
      azimuth = baseAzimuth + Math.sin((elapsed * Math.PI * 2) / swaySeconds) * swayRange;
    }
    if (shadowFrames++ % 30 === 0) renderer.shadowMap.needsUpdate = true;
    place();
    world.update(delta, camera);
    if (!world.render(camera)) {
      camera.layers.enable(2);
      renderer.render(scene, camera);
      camera.layers.disable(2);
    }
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
      world?.post?.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    onFrame: drawFrame,
  });

  const abort = new AbortController();
  const runtime = createAshfoxRuntime({
    scene,
    renderer: vp.renderer,
    camera,
    quality: 'balanced',
    loader: { loadAsync: (url) => loadGlbFromCache(url, { signal: abort.signal }) },
    fetchFn: fetch,
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    abort.abort();
    vp.dispose();
    runtime.dispose();
    world = null;
  };

  try {
    world = await runtime.loadWorld(src, {
      signal: abort.signal,
      structures: options.structures,
      enableAtmosphere: false,
      enablePost: true,
      streamSidecars: true,
    });
    if (disposed) return null;
  } catch (error) {
    dispose();
    if (error?.name !== 'AbortError') host.dataset.failed = 'true';
    return null;
  }

  const meta = world.root.userData.worldMeta ?? {};
  const frustum = computeWorldFrustumPlanes(world.root);
  camera.near = frustum.near;
  camera.far = frustum.far;
  worldSize = frustum.size;
  const spawnTarget = meta.cameraSpawn?.target;
  if (!Array.isArray(spawnTarget) || spawnTarget.length < 3) {
    dispose();
    throw new Error(`World manifest ${src} is missing required cameraSpawn.target`);
  }
  target = new THREE.Vector3(spawnTarget[0], spawnTarget[1], spawnTarget[2]);
  const { w, h } = vp.getSize();
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  place();
  try {
    await world.streamAround(camera);
    if (disposed) return null;
  } catch (error) {
    dispose();
    if (error?.name !== 'AbortError') host.dataset.failed = 'true';
    return null;
  }
  world.attachAtmosphere(vp.renderer, camera);
  world.post?.setSize(w, h);
  ready = true;
  vp.renderNow(0);
  host.dataset.ready = 'true';
  return { dispose };
};
