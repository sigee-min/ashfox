import * as THREE from 'three';
import { computeWorldFrustumPlanes } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { createAshfoxWorldAtmosphere } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { createAshfoxWorldPost } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { mountAshfoxWorldWater } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { loadGlbFromCache } from '../../../packages/render-core/src/glbCache.ts';
import { disposeGlbTree } from '../../../packages/render-core/src/glbLoad.ts';
import { loadWorldFromManifestUrl } from '../../../packages/render-core/src/worldLoader.ts';
import { createViewportHost } from './viewportHost.js';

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
  let root = null;
  let water = null;
  let disposed = false;
  let ready = false;
  let shadowFrames = 0;
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 4000);

  let atmo = null;
  let post = null;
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
    if (!ready) return;
    if (delta > 0) {
      elapsed += delta;
      azimuth = baseAzimuth + Math.sin((elapsed * Math.PI * 2) / swaySeconds) * swayRange;
    }
    if (shadowFrames++ % 30 === 0) renderer.shadowMap.needsUpdate = true;
    place();
    atmo.update(camera, delta);
    root.userData.updateFlora?.(delta);
    water.update(delta, atmo.getWaterEnv());
    if (!post.render(camera)) {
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
    canDraw: () => ready && !reduced.matches,
    onResize: (w, h) => {
      post?.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    onFrame: drawFrame,
  });
  vp.setPixelRatio(0.75);
  vp.setShadowEnabled(true);
  vp.setShadowAutoUpdate(false);
  vp.setMinIntervalMs(1000 / 30);

  atmo = createAshfoxWorldAtmosphere(scene, vp.renderer);
  post = createAshfoxWorldPost(vp.renderer, scene);
  const abort = new AbortController();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    abort.abort();
    vp.dispose();
    water?.dispose();
    post.dispose();
    atmo.dispose();
    if (root) disposeGlbTree(root);
  };

  try {
    const bundle = await loadWorldFromManifestUrl(src, {
      signal: abort.signal,
      structures: options.structures,
      camera,
      renderer: vp.renderer,
      loadGlb: loadGlbFromCache,
    });
    if (disposed) {
      disposeGlbTree(bundle.scene);
      return null;
    }
    root = bundle.scene;
    scene.add(root);
  } catch (error) {
    dispose();
    if (error?.name !== 'AbortError') host.dataset.failed = 'true';
    return null;
  }

  const meta = root.userData.worldMeta ?? {};
  const frustum = computeWorldFrustumPlanes(root);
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
  post.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  place();
  atmo.attach(root, camera);
  atmo.setEnabled(true);
  post.setEnabled(true);
  water = mountAshfoxWorldWater(root);
  ready = true;
  vp.renderNow(0);
  host.dataset.ready = 'true';
  return { dispose };
};
