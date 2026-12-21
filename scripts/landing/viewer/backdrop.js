import * as THREE from 'three';
import { computeWorldFrustumPlanes } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import {
  createViewportHost,
  wakeViewportScheduler,
} from '../../../packages/render-core/src/viewer/viewportHost.ts';
import { acquireWorldSession, loadWorldRuntime, renderSceneWithLayers } from './scene.js';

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
  let abort = null;
  let loadSeq = 0;
  let azimuth = baseAzimuth;
  let elapsed = 0;
  let world = null;
  let runtime = null;
  let sharedSession = null;
  let disposed = false;
  let ready = false;
  const isHostVisible = () => {
    if (typeof window === 'undefined' || typeof host.getBoundingClientRect !== 'function') {
      return true;
    }
    const r = host.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return true;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 0;
    const vw = window.innerWidth || document.documentElement?.clientWidth || 0;
    return r.bottom > 0 && r.right > 0 && (vh === 0 || r.top < vh) && (vw === 0 || r.left < vw);
  };
  let parked = !isHostVisible();
  let shadowFrames = 0;
  const target = new THREE.Vector3();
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
  const releaseRuntime = () => {
    loadSeq += 1;
    abort?.abort();
    abort = null;
    ready = false;
    delete host.dataset.ready;
    runtime?.dispose();
    runtime = world = null;
    sharedSession?.release();
    sharedSession = null;
  };
  const onReducedChange = () => {
    if (ready && !disposed && !parked) wakeViewportScheduler();
  };
  reduced.addEventListener?.('change', onReducedChange);

  const headerPx =
    typeof window !== 'undefined' && typeof getComputedStyle === 'function'
      ? Math.max(
          0,
          Math.round(
            parseFloat(
              getComputedStyle(document.documentElement).getPropertyValue('--header-height'),
            ) || 0,
          ),
        )
      : 0;
  let loadWorld = async () => null;
  const vp = createViewportHost(host, {
    isBackdrop: true,
    prepend: true,
    ariaHidden: true,
    clearAlpha: 1,
    pixelRatio: 0.75,
    shadowEnabled: true,
    shadowAutoUpdate: false,
    minIntervalMs: 1000 / 30,
    visibilityRootMargin: headerPx > 0 ? `-${headerPx}px 0px 0px 0px` : undefined,
    visibilityThreshold: 0.05,
    canDraw: () => ready && !parked && !reduced.matches,
    onResize: (w, h) => {
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
    },
    onVisibilityChange: (visible) => {
      if (disposed) return;
      if (!visible) {
        parked = true;
        releaseRuntime();
      } else if (parked) {
        parked = false;
        void loadWorld();
      }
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
    reduced.removeEventListener?.('change', onReducedChange);
    releaseRuntime();
    sharedSession?.release();
    sharedSession = null;
    vp.dispose();
  };

  const ensureSession = async (signal, mySeq) => {
    if (sharedSession) return sharedSession;
    const session = await acquireWorldSession(src, { signal, structures: options.structures });
    if (disposed || parked || signal?.aborted || mySeq !== loadSeq || sharedSession) {
      session.release();
      return null;
    }
    sharedSession = session;
    return session;
  };

  loadWorld = async () => {
    if (disposed || parked) return null;
    const mySeq = ++loadSeq;
    abort?.abort();
    const myAbort = (abort = new AbortController());
    let localRuntime = null;
    try {
      const session = await ensureSession(myAbort.signal, mySeq);
      if (!session || disposed || parked || mySeq !== loadSeq) return null;
      const loaded = await loadWorldRuntime({
        scene,
        renderer: vp.renderer,
        camera,
        src,
        signal: myAbort.signal,
        structures: options.structures,
        requireSpawnTarget: true,
        session,
      });
      localRuntime = loaded.runtime;
      if (disposed || parked || mySeq !== loadSeq) {
        localRuntime.dispose();
        return null;
      }
      const spawnTarget = loaded.world.root.userData.worldMeta.cameraSpawn.target;
      const frustum = computeWorldFrustumPlanes(loaded.world.root);
      camera.near = frustum.near;
      camera.far = frustum.far;
      worldSize = frustum.size;
      target.set(spawnTarget[0], spawnTarget[1], spawnTarget[2]);
      const { w, h } = vp.getSize();
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      place();
      await loaded.world.streamAround(camera);
      if (disposed || parked || mySeq !== loadSeq) {
        localRuntime.dispose();
        return null;
      }
      runtime = loaded.runtime;
      world = loaded.world;
      world.attachAtmosphere(vp.renderer, camera);
      ready = true;
      shadowFrames = 0;
      vp.renderNow(0);
      wakeViewportScheduler();
      host.dataset.ready = 'true';
      delete host.dataset.failed;
      return { dispose };
    } catch (error) {
      localRuntime?.dispose();
      if (error?.name === 'AbortError' || mySeq !== loadSeq || disposed || parked) return null;
      dispose();
      host.dataset.failed = 'true';
      if (
        /missing required cameraSpawn|missing valid worldMeta|missing required root/.test(
          error?.message || '',
        )
      ) {
        throw error;
      }
      return null;
    }
  };

  if (parked) return { dispose };
  return loadWorld();
};
