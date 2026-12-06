import * as THREE from 'three';
import { createWorldAtmosphere } from '../../../packages/render-core/src/worldAtmo.ts';
import { loadWorldFromManifestUrl } from '../../../packages/render-core/src/worldLoader.ts';
import { createWorldPost } from '../../../packages/render-core/src/worldPost.ts';
import { mountWorldWater } from '../../../packages/render-core/src/worldWater.ts';
import { isSoftwareWebGl } from '../../../packages/render-core/src/webglSoftware.ts';
import { loadGlbFromCache } from './cache.js';
import { configureStudioRenderer } from './ibl.js';

const disposeTree = (root) => {
  root.traverse((obj) => {
    if (!obj.isMesh) return;
    obj.geometry?.dispose();
    for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) mat?.dispose();
  });
};

/**
 * Non-interactive world backdrop: a slow camera sway around one framed angle, through the
 * canonical atmosphere and post chain. Swaying instead of orbiting keeps the coarse horizon
 * beyond the loaded chunk window out of frame. It renders only while visible and holds one frame under reduced
 * motion. `host.dataset.ready` is set after the first frame so the page can fade it in.
 */
export const mountWorldBackdrop = async (host, src, options = {}) => {
  const swaySeconds = options.swaySeconds ?? 70;
  const swayRange = options.swayRange ?? 0.18;
  const distance = options.distance ?? 0.3;
  const elevation = options.elevation ?? 0.5;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'low-power' });
  configureStudioRenderer(renderer);
  const software = isSoftwareWebGl(renderer);
  // A backdrop under a shade gains nothing from device pixels: draw at 3/4 scale (0.35 on SW) and
  // refresh the shadow map about once a second instead of every frame (the sun barely moves).
  renderer.setPixelRatio(software ? 0.35 : 0.75);
  renderer.shadowMap.enabled = !software;
  renderer.shadowMap.autoUpdate = false;
  renderer.domElement.setAttribute('aria-hidden', 'true');
  const scene = new THREE.Scene();
  const atmo = createWorldAtmosphere(scene, renderer, { fastSoftware: true });
  const post = createWorldPost(renderer, scene, { fastSoftware: true });
  const camera = new THREE.PerspectiveCamera(38, 1, 0.5, 4000);
  const abort = new AbortController();
  let root = null;
  let water = null;
  let disposed = false;
  let visible = true;
  const baseAzimuth = options.azimuth ?? 2.3;
  let azimuth = baseAzimuth;
  let elapsed = 0;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    abort.abort();
    renderer.setAnimationLoop(null);
    resizeObs.disconnect();
    visObs.disconnect();
    water?.dispose();
    post.dispose();
    atmo.dispose();
    if (root) disposeTree(root);
    renderer.dispose();
    renderer.domElement.remove();
  };

  const resize = () => {
    const w = host.clientWidth || 1;
    const h = host.clientHeight || 1;
    renderer.setSize(w, h, false);
    post.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const resizeObs = new ResizeObserver(resize);
  const visObs = new IntersectionObserver((entries) => {
    // Several changes can arrive in one batch (e.g. mid-scroll); only the latest one counts.
    visible = entries.at(-1)?.isIntersecting ?? true;
  });

  try {
    const bundle = await loadWorldFromManifestUrl(src, {
      signal: abort.signal,
      structures: options.structures,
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
  const size = meta.size || 256;
  const target = new THREE.Vector3(0, ((meta.heightMin ?? 0) + (meta.heightMax ?? 60)) * 0.35, 0);
  const place = () => {
    const radius = size * distance;
    camera.position.set(
      Math.sin(azimuth) * radius * Math.cos(elevation),
      target.y + radius * Math.sin(elevation),
      Math.cos(azimuth) * radius * Math.cos(elevation),
    );
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
  };

  host.prepend(renderer.domElement);
  resize();
  resizeObs.observe(host);
  visObs.observe(host);
  place();
  atmo.attach(root, camera);
  atmo.setEnabled(true);
  post.setEnabled(true);
  water = mountWorldWater(root);

  const clock = new THREE.Clock();
  let shadowFrames = 0;
  const frame = (delta) => {
    if (shadowFrames++ % 30 === 0) renderer.shadowMap.needsUpdate = true;
    place();
    atmo.update(camera, delta);
    root.userData.updateFlora?.(delta);
    water.update(delta, atmo.getWaterEnv());
    if (!post.render(camera)) renderer.render(scene, camera);
  };
  frame(0);
  host.dataset.ready = 'true';
  let pending = 0;
  const minInterval = software ? 1.0 : 1 / 30;
  renderer.setAnimationLoop(() => {
    pending += clock.getDelta();
    if (pending < minInterval) return;
    const delta = Math.min(pending, 0.1);
    pending = 0;
    if (disposed || reduced.matches || !visible || document.hidden) return;
    elapsed += delta;
    azimuth = baseAzimuth + Math.sin((elapsed * Math.PI * 2) / swaySeconds) * swayRange;
    frame(delta);
  });
  return { dispose };
};
