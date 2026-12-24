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
  createViewportHost,
  runWithSharedRenderer,
} from '../../../packages/render-core/src/viewer/viewportHost.ts';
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
const STUDIO_THUMB_BG = '#151a21';

const applyThumbUrl = (img, url) => {
  img.src = url;
  img.dataset.thumbReady = 'true';
  delete img.dataset.thumbPending;
  img.classList.add('is-rendered');
};

const isSupersededStagePoster = (img) => {
  const stageHost = img.closest?.('[data-stage-model]');
  if (!stageHost) return false;
  if (stageHost.dataset.phase === 'ready') return true;
  return Boolean(
    stageHost.closest?.('main.landing.has-live') && stageHost.dataset.phase !== 'failed',
  );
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

const captureInto2d = (captureCanvas, ctx2d, glCanvas, fillBg) => {
  if (fillBg) {
    ctx2d.fillStyle = fillBg;
    ctx2d.fillRect(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
  } else {
    ctx2d.clearRect(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
  }
  ctx2d.drawImage(glCanvas, 0, 0, THUMB_WIDTH, THUMB_HEIGHT);
  return captureCanvas;
};

const renderWorldThumb = async (captureCanvas, ctx2d, spec, asDataUrl) => {
  const worldScene = new THREE.Scene();
  const frustumCam = new THREE.PerspectiveCamera(46, THUMB_WIDTH / THUMB_HEIGHT, 0.25, 4000);
  // A world loads against the shared renderer, which a host that never draws keeps alive. The load
  // stays outside the borrow lock so frames stay responsive.
  const keeper = createViewportHost(document.createElement('div'), { canDraw: () => false });
  let prepared = null;
  try {
    const { runtime, world } = await loadWorldRuntime({
      scene: worldScene,
      renderer: keeper.renderer,
      camera: frustumCam,
      src: spec.src,
    });
    prepared = { runtime, world };
    const spawn = world.root.userData.worldMeta.cameraSpawn;
    const frustum = computeWorldFrustumPlanes(world.root);
    frustumCam.near = frustum.near;
    frustumCam.far = frustum.far;
    frustumCam.position.set(...spawn.position);
    frustumCam.lookAt(...spawn.target);
    frustumCam.updateMatrixWorld(true);
    frustumCam.updateProjectionMatrix();
    const { failed, lastError } = await world.streamAround(frustumCam);
    if (failed) throw new Error(`World ${spec.src} did not load: ${lastError}`);
    await runWithSharedRenderer((renderer) => {
      try {
        configureStudioRenderer(renderer);
        renderer.setPixelRatio(1);
        renderer.setSize(THUMB_WIDTH, THUMB_HEIGHT, false);
        renderer.setRenderTarget(null);
        renderer.setViewport(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
        renderer.setScissorTest(false);
        world.attachAtmosphere(renderer, frustumCam);
        world.updateStill(frustumCam, 1.2);
        if (!world.render(frustumCam)) renderSceneWithLayers(worldScene, frustumCam, renderer);
        captureInto2d(captureCanvas, ctx2d, renderer.domElement, null);
      } finally {
        runtime.dispose();
        prepared = null;
      }
    });
    return await snapCanvasOutput(captureCanvas, asDataUrl);
  } finally {
    prepared?.runtime.dispose();
    keeper.dispose();
  }
};

const renderAssetThumb = async (captureCanvas, ctx2d, studioScene, camera, spec, asDataUrl) => {
  const gltf = await loadGlbFromCache(spec.src);
  let pose = null;
  try {
    studioScene.add(gltf.scene);
    applyWorldInitialLod0(gltf.scene);
    pose = poseAssetForThumbnail(gltf.scene, gltf.animations, spec.domain, spec.peakTimeSec);
    const box = computeRenderedSceneBounds(gltf.scene);
    framePerspectiveOptically(camera, box, {
      azimuth: spec.domain === 'vfx' ? Math.PI + 0.58 : Math.PI + 0.65,
      elevation: spec.domain === 'structure' ? 0.42 : 0.34,
      padding: spec.domain === 'vfx' ? 1.16 : 1.14,
    });
    await runWithSharedRenderer((renderer) => {
      let studio = null;
      try {
        configureStudioRenderer(renderer);
        renderer.setPixelRatio(1);
        renderer.setSize(THUMB_WIDTH, THUMB_HEIGHT, false);
        studio = createStudioEnvironment(renderer, studioScene, camera, {
          quality: 'high',
          backdrop: 'neutral',
          look: landingLook(gltf, spec.domain),
        });
        studio.prepare(gltf.scene);
        fitDirectionalShadowBounds(studioScene, box);
        studio.setBackdrop('neutral', new THREE.Color(STUDIO_THUMB_BG));
        renderer.setRenderTarget(null);
        renderer.setViewport(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
        renderer.setScissorTest(false);
        studio.render(camera);
        captureInto2d(captureCanvas, ctx2d, renderer.domElement, STUDIO_THUMB_BG);
      } finally {
        studio?.dispose();
      }
    });
    return await snapCanvasOutput(captureCanvas, asDataUrl);
  } finally {
    pose?.dispose();
    studioScene.remove(gltf.scene);
    disposeObjectResources(gltf.scene);
  }
};

/** Thumbnail generator sharing the single Flyweight WebGLRenderer from ViewportHost. */
export const createThumbnailController = () => {
  let captureCanvas = null;
  let captureCtx = null;
  const studioScene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(34, THUMB_WIDTH / THUMB_HEIGHT, 0.05, 500);
  const cache = new Map();
  const inflight = new Map();
  const queue = [];
  const targetsByKey = new Map();
  let running = false;
  let observer = null;

  const ensureCapture2d = () => {
    if (captureCanvas && captureCtx) return { captureCanvas, captureCtx };
    captureCanvas = document.createElement('canvas');
    captureCanvas.width = THUMB_WIDTH;
    captureCanvas.height = THUMB_HEIGHT;
    captureCtx = captureCanvas.getContext('2d');
    if (!captureCtx) return null;
    return { captureCanvas, captureCtx };
  };
  const renderThumb = (spec, asDataUrl) => {
    const cap = ensureCapture2d();
    if (!cap) return Promise.resolve(null);
    return spec.domain === 'world'
      ? renderWorldThumb(cap.captureCanvas, cap.captureCtx, spec, asDataUrl)
      : renderAssetThumb(cap.captureCanvas, cap.captureCtx, studioScene, camera, spec, asDataUrl);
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
          (targets &&
            [...targets].some(
              (img) =>
                img.isConnected &&
                !img.hidden &&
                !img.closest('[hidden]') &&
                !isSupersededStagePoster(img),
            ));
        if (!visible) {
          targetsByKey.delete(job.key);
          inflight.delete(job.key);
          job.resolve(null);
          continue;
        }
        let url = null;
        try {
          url = await renderThumb(job.spec, job.asDataUrl);
        } catch {
          url = null;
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
    if (isSupersededStagePoster(img)) return;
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
        isSupersededStagePoster(img) ||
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
  const getStats = () => ({
    cacheSize: cache.size,
    queueLength: queue.length,
    inflightCount: inflight.size,
  });

  return { observe, render, getStats };
};
