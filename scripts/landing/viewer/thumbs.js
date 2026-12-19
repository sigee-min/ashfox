import * as THREE from 'three';
import {
  applyWorldInitialLod0,
  computeRenderedSceneBounds,
  computeWorldFrustumPlanes,
  framePerspectiveOptically,
} from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { loadGlbFromCache } from '../../../packages/render-core/src/glbCache.ts';
import { poseAssetForThumbnail } from '../../../packages/render-core/src/viewer/playback.ts';
import {
  configureStudioRenderer,
  createStudioEnvironment,
  fitDirectionalShadowBounds,
} from '../../../packages/render-core/src/viewportEnvironment.ts';
import {
  disposeObjectResources,
  landingLook,
  loadWorldRuntime,
  renderSceneWithLayers,
} from './scene.js';
import { normalizeThumbSpec, parseThumbSpec, thumbSpecKey } from './thumbSpec.js';

const THUMB_WIDTH = 640;
const THUMB_HEIGHT = 480;

const applyThumbUrl = (img, url) => {
  img.src = url;
  img.dataset.thumbReady = 'true';
  delete img.dataset.thumbPending;
  img.classList.add('is-rendered');
};

const snapCanvasOutput = (canvas, asDataUrl) =>
  asDataUrl || typeof canvas.toBlob !== 'function'
    ? Promise.resolve(canvas.toDataURL('image/png'))
    : new Promise((resolve) =>
        canvas.toBlob(
          (blob) => resolve(blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/png')),
          'image/png',
        ),
      );

const renderThumb = async ({ canvas, renderer, studioScene, camera }, spec, asDataUrl) => {
  if (spec.domain === 'world') {
    const worldScene = new THREE.Scene();
    const { runtime, world } = await loadWorldRuntime({
      scene: worldScene,
      renderer,
      src: spec.src,
      structures: spec.structures,
    });
    try {
      await Promise.all(world.manifest.chunks.map((c) => world.loadChunk(c.cx, c.cz)));
      const frustum = computeWorldFrustumPlanes(world.root);
      const spawn = world.manifest.cameraSpawn;
      const cam = new THREE.PerspectiveCamera(
        spawn?.fovDeg ?? 46,
        THUMB_WIDTH / THUMB_HEIGHT,
        frustum.near,
        frustum.far,
      );
      if (spawn) {
        cam.position.set(...spawn.position);
        cam.lookAt(...spawn.target);
        cam.updateMatrixWorld(true);
        cam.updateProjectionMatrix();
      } else {
        framePerspectiveOptically(
          cam,
          computeRenderedSceneBounds(world.root, { excludeHorizon: true }),
          { azimuth: 0.66, elevation: 0.34, padding: 1.14 },
        );
      }
      world.attachAtmosphere(renderer, cam);
      world.updateStill(cam, 1.2);
      if (!world.render(cam)) renderSceneWithLayers(worldScene, cam, renderer);
      return await snapCanvasOutput(canvas, asDataUrl);
    } finally {
      runtime.dispose();
      renderer.setRenderTarget(null);
    }
  }
  const gltf = await loadGlbFromCache(spec.src);
  let pose = null;
  let studio = null;
  try {
    studioScene.add(gltf.scene);
    applyWorldInitialLod0(gltf.scene);
    pose = poseAssetForThumbnail(gltf.scene, gltf.animations, spec.domain, spec.peakTimeSec);
    const box = computeRenderedSceneBounds(gltf.scene);
    fitDirectionalShadowBounds(studioScene, box);
    framePerspectiveOptically(camera, box, {
      azimuth: spec.domain === 'vfx' ? Math.PI + 0.58 : Math.PI + 0.65,
      elevation: spec.domain === 'structure' ? 0.42 : 0.34,
      padding: spec.domain === 'vfx' ? 1.16 : 1.14,
    });
    studio = createStudioEnvironment(renderer, studioScene, camera, {
      quality: 'high',
      backdrop: 'neutral',
      look: landingLook(gltf, spec.domain),
    });
    studio.prepare(gltf.scene);
    studio.setBackdrop('neutral', new THREE.Color('#151a21'));
    renderer.setRenderTarget(null);
    renderer.setViewport(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
    renderer.setScissorTest(false);
    studio.render(camera);
    return await snapCanvasOutput(canvas, asDataUrl);
  } finally {
    studio?.dispose();
    pose?.dispose();
    studioScene.remove(gltf.scene);
    disposeObjectResources(gltf.scene);
  }
};

export const createThumbnailController = () => {
  let ctx = null;
  let ctxFailed = false;
  const cache = new Map();
  const inflight = new Map();
  const queue = [];
  const targetsByKey = new Map();
  let running = false;
  let observer = null;

  const getCtx = () => {
    if (ctx || ctxFailed) return ctx;
    try {
      const canvas = document.createElement('canvas');
      canvas.width = THUMB_WIDTH;
      canvas.height = THUMB_HEIGHT;
      const renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        preserveDrawingBuffer: true,
        alpha: false,
      });
      renderer.setPixelRatio(1);
      renderer.setSize(THUMB_WIDTH, THUMB_HEIGHT, false);
      configureStudioRenderer(renderer);
      ctx = {
        canvas,
        renderer,
        studioScene: new THREE.Scene(),
        camera: new THREE.PerspectiveCamera(34, THUMB_WIDTH / THUMB_HEIGHT, 0.05, 500),
      };
      return ctx;
    } catch {
      ctxFailed = true;
      return null;
    }
  };
  const pumpQueue = async () => {
    if (running) return;
    running = true;
    try {
      for (let head = 0; head < queue.length; head++) {
        const job = queue[head];
        const targets = targetsByKey.get(job.key);
        const visible =
          job.asDataUrl ||
          (targets && [...targets].some((img) => img.isConnected && !img.closest('[hidden]')));
        if (!visible) {
          targetsByKey.delete(job.key);
          inflight.delete(job.key);
          job.resolve(null);
          continue;
        }
        let url = null;
        const c = getCtx();
        if (c) {
          try {
            url = await renderThumb(c, job.spec, job.asDataUrl);
          } catch {
            url = null;
          }
        }
        if (url && !job.asDataUrl) cache.set(job.key, url);
        if (url && targets) {
          for (const img of targets) if (img.isConnected) applyThumbUrl(img, url);
          targetsByKey.delete(job.key);
        }
        inflight.delete(job.key);
        job.resolve(url);
        if (head + 1 < queue.length && typeof setTimeout === 'function')
          await new Promise((r) => setTimeout(r, 0));
      }
      queue.length = 0;
    } finally {
      running = false;
    }
  };
  const render = (spec, { asDataUrl = false } = {}) => {
    const normalized = normalizeThumbSpec(spec);
    if (!normalized) return Promise.resolve(null);
    const key = thumbSpecKey(normalized);
    if (!asDataUrl && cache.has(key)) return Promise.resolve(cache.get(key));
    if (!asDataUrl && inflight.has(key)) return inflight.get(key);
    const promise = new Promise((resolve) => {
      queue.push({ key, spec: normalized, asDataUrl, resolve });
      void pumpQueue();
    });
    if (!asDataUrl) inflight.set(key, promise);
    return promise;
  };
  const scheduleImg = (img) => {
    const spec = parseThumbSpec(img?.dataset);
    if (!spec) return;
    const key = thumbSpecKey(spec);
    if (cache.has(key)) return applyThumbUrl(img, cache.get(key));
    if (!targetsByKey.has(key)) targetsByKey.set(key, new Set());
    targetsByKey.get(key).add(img);
    void render(spec);
  };
  const observe = (root = document) => {
    if (!root?.querySelectorAll) return;
    if (!observer && typeof IntersectionObserver !== 'undefined') {
      observer = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting || entry.target.closest('[hidden]')) continue;
            observer.unobserve(entry.target);
            scheduleImg(entry.target);
          }
        },
        { rootMargin: '240px 0px' },
      );
    }
    for (const img of root.querySelectorAll('img[data-thumb-src]')) {
      if (
        img.dataset.thumbReady === 'true' ||
        /\.png(?:\?|$)/iu.test(img.getAttribute('src') || '')
      )
        continue;
      const spec = parseThumbSpec(img.dataset);
      if (spec && cache.has(thumbSpecKey(spec))) scheduleImg(img);
      else if (!img.closest('[hidden]')) {
        if (observer) observer.observe(img);
        else scheduleImg(img);
      }
    }
  };

  return { observe, render };
};
