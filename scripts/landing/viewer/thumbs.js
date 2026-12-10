import * as THREE from 'three';
import {
  computeRenderedSceneBounds,
  framePerspectiveOptically,
} from '../../../library/sdk/three/adapters/v185/index.ts';
import {
  applyWorldInitialLod0,
  computeWorldFrustumPlanes,
} from '../../../library/sdk/three/adapters/v185/index.ts';
import { createAshfoxWorldAtmosphere } from '../../../library/sdk/three/adapters/v185/index.ts';
import { createAshfoxWorldPost } from '../../../library/sdk/three/adapters/v185/index.ts';
import { mountAshfoxWorldWater } from '../../../library/sdk/three/adapters/v185/index.ts';
import {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
} from '../../../packages/render-core/src/expressionPose.ts';
import { loadGlbFromCache } from '../../../packages/render-core/src/glbCache.ts';
import {
  applyStudioEnvironment,
  addViewportLighting,
  configureStudioRendererTone,
  fitDirectionalShadowBounds,
} from '../../../packages/render-core/src/viewportEnvironment.ts';
import { loadWorldFromManifestUrl } from '../../../packages/render-core/src/worldLoader.ts';
import { disposeObjectResources } from './scene.js';
import { normalizeThumbSpec, parseThumbSpec, thumbSpecKey } from './thumbSpec.js';

const THUMB_WIDTH = 640;
const THUMB_HEIGHT = 480;

const createBackdropTexture = () => {
  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(32, 28, 4, 32, 32, 46);
  grad.addColorStop(0, '#1e242d');
  grad.addColorStop(0.65, '#12161c');
  grad.addColorStop(1, '#090b0f');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
};

const applyThumbUrl = (img, url) => {
  img.src = url;
  img.dataset.thumbReady = 'true';
  delete img.dataset.thumbPending;
  img.classList.add('is-rendered');
};

const applyClipPose = (sceneRoot, animations, domain, peakTimeSec) => {
  if (!animations?.length) return null;
  const variants = collectGltfExpressionVariants(sceneRoot);
  resetGltfExpressionVariants(variants);
  const mixer = new THREE.AnimationMixer(sceneRoot);
  const previewClip = sceneRoot?.userData?.ashfoxPreviewClip;
  const preferred =
    (previewClip && animations.find((c) => c.name === previewClip)) ||
    animations.find((c) => /idle|hover|sway|shamble/i.test(c.name)) ||
    animations[0];
  const action = mixer.clipAction(preferred);
  action.play();
  const seekTime = Number.isFinite(peakTimeSec) ? peakTimeSec : domain === 'vfx' ? 0.25 : 0.15;
  mixer.setTime(seekTime);
  resetUnanimatedExpressionVariants(variants, clipAnimatedScaleNodeNames(preferred));
  return mixer;
};

const loadWorldPreviewRoot = async (manifestUrl, structures) => {
  const bundle = await loadWorldFromManifestUrl(manifestUrl, {
    structures,
    loadGlb: loadGlbFromCache,
  });
  return { root: bundle.scene, manifest: bundle.manifest };
};

const snapCanvasOutput = (canvas, asDataUrl) => {
  if (asDataUrl || typeof canvas.toBlob !== 'function') {
    return Promise.resolve(canvas.toDataURL('image/png'));
  }
  return new Promise((resolve) => {
    canvas.toBlob((blob) => {
      resolve(blob ? URL.createObjectURL(blob) : canvas.toDataURL('image/png'));
    }, 'image/png');
  });
};

const createSharedThumbContext = () => {
  let state = null;
  let failed = false;
  return () => {
    if (state) return state;
    if (failed) return null;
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
      configureStudioRendererTone(renderer);
      renderer.setPixelRatio(1);
      renderer.setSize(THUMB_WIDTH, THUMB_HEIGHT, false);
      const studioScene = new THREE.Scene();
      const backdrop = createBackdropTexture();
      if (backdrop) studioScene.background = backdrop;
      applyStudioEnvironment(renderer, studioScene);
      addViewportLighting(studioScene);
      const camera = new THREE.PerspectiveCamera(34, THUMB_WIDTH / THUMB_HEIGHT, 0.05, 500);
      state = { canvas, renderer, studioScene, camera };
      return state;
    } catch {
      failed = true;
      return null;
    }
  };
};

const renderGlbAsset = async (ctx, spec, asDataUrl) => {
  const { canvas, renderer, studioScene, camera } = ctx;
  const gltf = await loadGlbFromCache(spec.src);
  let mixer = null;
  try {
    studioScene.add(gltf.scene);
    applyWorldInitialLod0(gltf.scene);
    mixer = applyClipPose(gltf.scene, gltf.animations, spec.domain, spec.peakTimeSec);
    const box = computeRenderedSceneBounds(gltf.scene);
    fitDirectionalShadowBounds(studioScene, box);
    framePerspectiveOptically(camera, box, {
      azimuth: spec.domain === 'vfx' ? Math.PI + 0.58 : Math.PI + 0.65,
      elevation: spec.domain === 'structure' ? 0.42 : 0.34,
      padding: spec.domain === 'vfx' ? 1.16 : 1.14,
    });
    configureStudioRendererTone(renderer);
    renderer.setRenderTarget(null);
    renderer.setViewport(0, 0, THUMB_WIDTH, THUMB_HEIGHT);
    renderer.setScissorTest(false);
    renderer.render(studioScene, camera);
    return await snapCanvasOutput(canvas, asDataUrl);
  } finally {
    mixer?.stopAllAction();
    mixer?.uncacheRoot(gltf.scene);
    studioScene.remove(gltf.scene);
    disposeObjectResources(gltf.scene);
  }
};

const renderWorldAsset = async (ctx, spec, asDataUrl) => {
  const { canvas, renderer } = ctx;
  const worldScene = new THREE.Scene();
  const atmo = createAshfoxWorldAtmosphere(worldScene, renderer);
  const post = createAshfoxWorldPost(renderer, worldScene);
  let worldRoot = null;
  let water = null;
  try {
    const loaded = await loadWorldPreviewRoot(spec.src, spec.structures);
    worldRoot = loaded.root;
    worldScene.add(worldRoot);
    const frustum = computeWorldFrustumPlanes(worldRoot);
    const spawn = loaded.manifest.cameraSpawn;
    const camera = new THREE.PerspectiveCamera(
      spawn?.fovDeg ?? 46,
      THUMB_WIDTH / THUMB_HEIGHT,
      frustum.near,
      frustum.far,
    );
    if (spawn) {
      camera.position.set(spawn.position[0], spawn.position[1], spawn.position[2]);
      camera.lookAt(spawn.target[0], spawn.target[1], spawn.target[2]);
      camera.updateMatrixWorld(true);
      camera.updateProjectionMatrix();
    } else {
      const box = computeRenderedSceneBounds(worldRoot, { excludeHorizon: true });
      framePerspectiveOptically(camera, box, { azimuth: 0.66, elevation: 0.34, padding: 1.14 });
    }

    atmo.attach(worldRoot, camera);
    atmo.setEnabled(true);
    atmo.update(camera, 0);
    water = mountAshfoxWorldWater(worldRoot);
    water.update(1.2, atmo.getWaterEnv());
    post.setSize(THUMB_WIDTH, THUMB_HEIGHT);
    post.setEnabled(true);
    if (!post.render(camera)) {
      camera.layers.enable(2);
      renderer.render(worldScene, camera);
      camera.layers.disable(2);
    }
    return await snapCanvasOutput(canvas, asDataUrl);
  } finally {
    water?.dispose();
    post.setEnabled(false);
    post.dispose();
    atmo.dispose();
    renderer.setRenderTarget(null);
    if (worldRoot) {
      worldScene.remove(worldRoot);
      disposeObjectResources(worldRoot);
    }
  }
};

const needsClientRender = (img) => {
  if (!img?.dataset?.thumbSrc) return false;
  if (img.dataset.thumbReady === 'true') return false;
  const current = img.getAttribute('src') || '';
  return !/\.png(?:\?|$)/iu.test(current);
};

const applyUrlToTargets = (targetsByKey, key, url) => {
  const imgs = targetsByKey.get(key);
  if (!imgs) return;
  for (const img of imgs) {
    if (img.isConnected) applyThumbUrl(img, url);
  }
  targetsByKey.delete(key);
};

const hasVisibleTarget = (targetsByKey, key) => {
  const imgs = targetsByKey.get(key);
  if (!imgs) return false;
  for (const img of imgs) {
    if (img.isConnected && !img.closest('[hidden]')) return true;
  }
  return false;
};

const yieldMainThread = () =>
  typeof setTimeout === 'function' ? new Promise((r) => setTimeout(r, 0)) : Promise.resolve();

const runThumbJob = async (getCtx, job) => {
  const ctx = getCtx();
  if (!ctx) return null;
  try {
    return job.spec.domain === 'world'
      ? await renderWorldAsset(ctx, job.spec, job.asDataUrl)
      : await renderGlbAsset(ctx, job.spec, job.asDataUrl);
  } catch {
    return null;
  }
};

export const createThumbnailController = () => {
  const getCtx = createSharedThumbContext();
  const cache = new Map();
  const inflight = new Map();
  const queue = [];
  const targetsByKey = new Map();
  let running = false;
  let observer = null;

  const pumpQueue = async () => {
    if (running) return;
    running = true;
    try {
      let head = 0;
      while (head < queue.length) {
        const job = queue[head++];
        if (!job.asDataUrl && !hasVisibleTarget(targetsByKey, job.key)) {
          targetsByKey.delete(job.key);
          inflight.delete(job.key);
          job.resolve(null);
          continue;
        }
        const url = await runThumbJob(getCtx, job);
        if (url && !job.asDataUrl) cache.set(job.key, url);
        if (url) applyUrlToTargets(targetsByKey, job.key, url);
        inflight.delete(job.key);
        job.resolve(url);
        if (head < queue.length) await yieldMainThread();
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
    const cached = cache.get(key);
    if (cached) {
      applyThumbUrl(img, cached);
      return;
    }
    let set = targetsByKey.get(key);
    if (!set) {
      set = new Set();
      targetsByKey.set(key, set);
    }
    set.add(img);
    void render(spec);
  };

  const ensureObserver = () => {
    if (observer || typeof IntersectionObserver === 'undefined') return observer;
    observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const img = entry.target;
          if (img.closest('[hidden]')) continue;
          observer.unobserve(img);
          scheduleImg(img);
        }
      },
      { rootMargin: '240px 0px' },
    );
    return observer;
  };

  const observe = (root = document) => {
    if (!root || typeof root.querySelectorAll !== 'function') return;
    const io = ensureObserver();
    for (const img of root.querySelectorAll('img[data-thumb-src]')) {
      if (!needsClientRender(img)) continue;
      const spec = parseThumbSpec(img.dataset);
      if (spec && cache.has(thumbSpecKey(spec))) {
        scheduleImg(img);
        continue;
      }
      if (img.closest('[hidden]')) continue;
      if (io) io.observe(img);
      else scheduleImg(img);
    }
  };

  return { observe, render };
};
