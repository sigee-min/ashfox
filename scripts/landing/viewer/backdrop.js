import * as THREE from 'three';
import { createWorldAtmosphere } from '../../../packages/render-core/src/worldAtmo.ts';
import { computeWorldFrustumPlanes } from '../../../packages/render-core/src/worldLoadHelp.ts';
import { loadWorldFromManifestUrl } from '../../../packages/render-core/src/worldLoader.ts';
import { createWorldPost } from '../../../packages/render-core/src/worldPost.ts';
import { mountWorldWater } from '../../../packages/render-core/src/worldWater.ts';
import { loadGlbFromCache } from './cache.js';
import { createViewportHost } from './viewportHost.js';

const disposeTree = (root) => {
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.geometry?.dispose();
    for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) mat?.dispose();
  });
};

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
  camera.layers.enable(1);

  let atmo = null;
  let post = null;
  let target = new THREE.Vector3();
  let worldSize = 256;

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
  vp.setPixelRatio(vp.isSoftware ? 0.35 : 0.75);
  vp.setShadowEnabled(!vp.isSoftware);
  vp.setShadowAutoUpdate(false);
  vp.setMinIntervalMs(vp.isSoftware ? 1000 : 1000 / 30);

  atmo = createWorldAtmosphere(scene, vp.renderer, { fastSoftware: true });
  post = createWorldPost(vp.renderer, scene, { fastSoftware: true });
  const abort = new AbortController();

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    abort.abort();
    vp.dispose();
    water?.dispose();
    post.dispose();
    atmo.dispose();
    if (root) disposeTree(root);
  };

  try {
    const bundle = await loadWorldFromManifestUrl(src, {
      signal: abort.signal,
      structures: options.structures,
      camera,
      renderer: vp.renderer,
      loadGlb: loadGlbFromCache,
    });
    if (disposed) return null;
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
  target = spawnTarget
    ? new THREE.Vector3(spawnTarget[0], spawnTarget[1], spawnTarget[2])
    : new THREE.Vector3(0, ((meta.heightMin ?? 0) + (meta.heightMax ?? 60)) * 0.35, 0);
  const { w, h } = vp.getSize();
  post.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  place();
  atmo.attach(root, camera);
  atmo.setEnabled(true);
  post.setEnabled(true);
  water = mountWorldWater(root);
  ready = true;
  vp.renderNow(0);
  host.dataset.ready = 'true';
  return { dispose };
};
