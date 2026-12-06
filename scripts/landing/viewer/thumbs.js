import * as THREE from 'three';
import {
  computeRenderedSceneBounds,
  framePerspectiveOptically,
} from '../../../packages/render-core/src/bounds.ts';
import {
  clipAnimatedScaleNodeNames,
  collectGltfExpressionVariants,
  resetGltfExpressionVariants,
  resetUnanimatedExpressionVariants,
} from '../../../packages/render-core/src/expressionPose.ts';
import {
  addViewportLighting,
  applyStudioEnvironment,
  configureStudioRendererTone,
  fitDirectionalShadowBounds,
} from '../../../packages/render-core/src/viewportEnvironment.ts';
import { createWorldAtmosphere } from '../../../packages/render-core/src/worldAtmo.ts';
import { createWorldPost } from '../../../packages/render-core/src/worldPost.ts';
import {
  applyInitialLod0,
  computeWorldFrustumPlanes,
} from '../../../packages/render-core/src/worldLoadHelp.ts';
import { loadWorldFromManifestUrl } from '../../../packages/render-core/src/worldLoader.ts';
import { mountWorldWater } from '../../../packages/render-core/src/worldWater.ts';
import { bindWorldRootPom } from '../../../packages/render-core/src/worldWaterPom.ts';
import { loadGlbFromCache } from './cache.js';
import { disposeObjectResources } from './scene.js';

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
  img.classList.add('is-rendered');
};

const applyClipPose = (sceneRoot, animations, domain, peakTimeSec) => {
  if (!animations?.length) return null;
  const variants = collectGltfExpressionVariants(sceneRoot);
  resetGltfExpressionVariants(variants);
  const mixer = new THREE.AnimationMixer(sceneRoot);
  const preferred =
    animations.find((c) => c.name === 'wing_display') ||
    animations.find((c) => /idle|hover|sway|shamble/i.test(c.name)) ||
    animations[0];
  const action = mixer.clipAction(preferred);
  action.play();
  const seekTime = Number.isFinite(peakTimeSec) ? peakTimeSec : domain === 'vfx' ? 0.25 : 0.15;
  mixer.setTime(seekTime);
  resetUnanimatedExpressionVariants(variants, clipAnimatedScaleNodeNames(preferred));
  return mixer;
};

const resolveRelativeUrl = (relPath, baseUrl) => {
  if (/^(https?:|blob:|data:)/i.test(relPath)) return relPath;
  const base = new URL(baseUrl, window.location.href);
  return new URL(relPath, base).href;
};

const loadWorldPreviewRoot = async (manifestUrl, structures) => {
  const res = await fetch(manifestUrl);
  if (!res.ok) throw new Error(`Failed to fetch world manifest (${res.status}): ${manifestUrl}`);
  const manifest = await res.json();
  if (!manifest.horizonFile) {
    const bundle = await loadWorldFromManifestUrl(manifestUrl, {
      structures,
      loadGlb: loadGlbFromCache,
    });
    return { root: bundle.scene, manifest };
  }
  const root = new THREE.Group();
  root.name = `world_${manifest.id || 'scene'}`;
  root.userData.worldMeta = {
    size: manifest.size || 256,
    heightMin: manifest.heightMin ?? -20,
    heightMax: manifest.heightMax ?? 90,
    ...(manifest.playableBounds ? { playableBounds: manifest.playableBounds } : {}),
    ...(manifest.cameraSpawn ? { cameraSpawn: manifest.cameraSpawn } : {}),
    worldState: manifest.worldState || null,
  };
  const partUrls = [manifest.horizonFile, manifest.canopyFile].filter(Boolean);
  const parts = await Promise.all(
    partUrls.map((rel) => loadGlbFromCache(resolveRelativeUrl(rel, manifestUrl))),
  );
  for (const part of parts) {
    applyInitialLod0(part.scene);
    root.add(part.scene);
  }
  bindWorldRootPom(root, root);
  return { root, manifest };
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
    applyInitialLod0(gltf.scene);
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
  const atmo = createWorldAtmosphere(worldScene, renderer, { fastSoftware: true });
  const post = createWorldPost(renderer, worldScene, { fastSoftware: true });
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
    water = mountWorldWater(worldRoot);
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

const readImgSpec = (img) => {
  const src = img.dataset.thumbSrc;
  if (!src) return null;
  const peakRaw = img.dataset.thumbPeak;
  const peakTimeSec = peakRaw !== undefined && peakRaw !== '' ? Number(peakRaw) : undefined;
  return {
    src,
    domain: img.dataset.thumbDomain || 'model',
    peakTimeSec: Number.isFinite(peakTimeSec) ? peakTimeSec : undefined,
  };
};

const needsClientRender = (img) => {
  if (!img?.dataset?.thumbSrc) return false;
  if (img.dataset.thumbReady === 'true') return false;
  const current = img.getAttribute('src') || '';
  if (/\.png(?:\?|$)/iu.test(current) && !current.endsWith('.svg')) return false;
  return true;
};

export const createThumbnailController = () => {
  const getCtx = createSharedThumbContext();
  const cache = new Map();
  const inflight = new Map();
  const queue = [];
  const targetsByKey = new Map();
  let running = false;
  let observer = null;

  const applyUrlToTargets = (key, url) => {
    const imgs = targetsByKey.get(key);
    if (!imgs) return;
    for (const img of imgs) {
      if (!img.isConnected) continue;
      applyThumbUrl(img, url);
    }
    targetsByKey.delete(key);
  };

  const hasVisibleTarget = (key) => {
    const imgs = targetsByKey.get(key);
    if (!imgs) return false;
    for (const img of imgs) {
      if (img.isConnected && !img.closest('[hidden]')) return true;
    }
    return false;
  };

  const yieldMainThread = () =>
    typeof setTimeout === 'function' ? new Promise((r) => setTimeout(r, 0)) : Promise.resolve();

  const pumpQueue = async () => {
    if (running) return;
    running = true;
    try {
      let head = 0;
      while (head < queue.length) {
        const job = queue[head++];
        if (!job.asDataUrl && !hasVisibleTarget(job.spec.src)) {
          targetsByKey.delete(job.spec.src);
          inflight.delete(job.spec.src);
          job.resolve(null);
          continue;
        }
        const ctx = getCtx();
        if (!ctx) {
          job.resolve(null);
          continue;
        }
        try {
          const url =
            job.spec.domain === 'world'
              ? await renderWorldAsset(ctx, job.spec, job.asDataUrl)
              : await renderGlbAsset(ctx, job.spec, job.asDataUrl);
          if (url && !job.asDataUrl) cache.set(job.spec.src, url);
          if (url) applyUrlToTargets(job.spec.src, url);
          job.resolve(url);
        } catch {
          job.resolve(null);
        } finally {
          inflight.delete(job.spec.src);
        }
        if (head < queue.length) await yieldMainThread();
      }
      queue.length = 0;
    } finally {
      running = false;
    }
  };

  const render = (spec, { asDataUrl = false } = {}) => {
    if (!spec?.src) return Promise.resolve(null);
    if (!asDataUrl && cache.has(spec.src)) return Promise.resolve(cache.get(spec.src));
    if (!asDataUrl && inflight.has(spec.src)) return inflight.get(spec.src);
    const promise = new Promise((resolve) => {
      queue.push({ spec, asDataUrl, resolve });
      void pumpQueue();
    });
    if (!asDataUrl) inflight.set(spec.src, promise);
    return promise;
  };

  const scheduleImg = (img) => {
    const spec = readImgSpec(img);
    if (!spec) return;
    const cached = cache.get(spec.src);
    if (cached) {
      applyThumbUrl(img, cached);
      return;
    }
    let set = targetsByKey.get(spec.src);
    if (!set) {
      set = new Set();
      targetsByKey.set(spec.src, set);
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
      if (cache.has(img.dataset.thumbSrc)) {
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
