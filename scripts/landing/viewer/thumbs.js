import * as THREE from 'three';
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
import { loadWorldFromManifestUrl } from '../../../packages/render-core/src/worldLoader.ts';
import { createWorldPost } from '../../../packages/render-core/src/worldPost.ts';
import { mountWorldWater } from '../../../packages/render-core/src/worldWater.ts';
import { bindWorldRootPom } from '../../../packages/render-core/src/worldWaterPom.ts';
import { loadGlbFromCache } from './cache.js';
import { disposeObjectResources } from './scene.js';

const THUMB_WIDTH = 640;
const THUMB_HEIGHT = 480;
const CORNERS = [
  [-1, -1, -1],
  [1, -1, -1],
  [-1, 1, -1],
  [1, 1, -1],
  [-1, -1, 1],
  [1, -1, 1],
  [-1, 1, 1],
  [1, 1, 1],
];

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

const isVisibleInHierarchy = (obj) => {
  for (let cur = obj; cur; cur = cur.parent) {
    if (!cur.visible) return false;
    const s = cur.scale;
    if (Math.abs(s.x) < 1e-4 && Math.abs(s.y) < 1e-4 && Math.abs(s.z) < 1e-4) return false;
  }
  return true;
};

const hideLowerLods = (rootObj) => {
  const lodNodes = [];
  rootObj.traverse((node) => {
    const match = /_LOD([0-9]+)$/i.exec(node.name || '');
    if (match) lodNodes.push({ tier: Number(match[1]), node });
  });
  if (lodNodes.length === 0) return;
  const minTier = Math.min(...lodNodes.map((item) => item.tier));
  for (const item of lodNodes) item.node.visible = item.tier === minTier;
};

const computeTightBox = (rootObj) => {
  const box = new THREE.Box3();
  const meshBox = new THREE.Box3();
  rootObj.updateMatrixWorld(true);
  rootObj.traverse((obj) => {
    if (!obj.isMesh || !obj.geometry || !isVisibleInHierarchy(obj)) return;
    obj.geometry.computeBoundingBox();
    if (!obj.geometry.boundingBox || obj.geometry.boundingBox.isEmpty()) return;
    meshBox.copy(obj.geometry.boundingBox).applyMatrix4(obj.matrixWorld);
    box.union(meshBox);
  });
  if (box.isEmpty()) box.setFromObject(rootObj);
  return box;
};

const frameGlbCamera = (camera, box, domain) => {
  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  const azimuth = domain === 'vfx' ? Math.PI + 0.58 : Math.PI + 0.65;
  const elevation = domain === 'structure' ? 0.42 : 0.34;
  const dir = new THREE.Vector3(
    Math.sin(azimuth) * Math.cos(elevation),
    Math.sin(elevation),
    Math.cos(azimuth) * Math.cos(elevation),
  ).normalize();
  const right = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), dir).normalize();
  const up = new THREE.Vector3().crossVectors(dir, right).normalize();

  const tanHalfV = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2);
  const tanHalfH = tanHalfV * camera.aspect;
  const hx = Math.max(0.1, size.x / 2);
  const hy = Math.max(0.1, size.y / 2);
  const hz = Math.max(0.1, size.z / 2);
  let minDistance = 0;
  for (const [cx, cy, cz] of CORNERS) {
    const sx = cx * hx;
    const sy = cy * hy;
    const sz = cz * hz;
    const rx = sx * right.x + sy * right.y + sz * right.z;
    const ry = sx * up.x + sy * up.y + sz * up.z;
    const rz = sx * dir.x + sy * dir.y + sz * dir.z;
    minDistance = Math.max(
      minDistance,
      rz + Math.max(Math.abs(rx) / tanHalfH, Math.abs(ry) / tanHalfV),
    );
  }
  const padding = domain === 'vfx' ? 1.12 : 1.08;
  const distance = Math.max(0.8, minDistance * padding);
  camera.position.copy(center).addScaledVector(dir, distance);
  camera.near = Math.max(0.02, distance * 0.02);
  camera.far = Math.max(200, distance * 8);
  camera.lookAt(center);
  camera.updateProjectionMatrix();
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

const resolveWorldVistaCamera = (manifest, vista) => {
  const size = manifest.size || 256;
  const seaLevel = 0;
  const heightMax = manifest.heightMax ?? 90;
  const edge = vista?.edge === 'landlocked' ? 'landlocked' : 'ocean';
  const zoom = Math.max(0.1, vista?.zoom ?? 1);
  const az =
    vista?.azimuth !== undefined
      ? (vista.azimuth * Math.PI) / 180
      : Math.atan2(-size * 0.44, size * 0.46);
  if (edge === 'landlocked') {
    const half = size * 0.5;
    const [sinA, cosA] = [Math.sin(az), Math.cos(az)];
    const edgeDist = half / Math.max(Math.abs(sinA), Math.abs(cosA), 1e-6);
    const horizDist = Math.min((edgeDist * 0.66) / zoom, edgeDist * 0.72);
    const lookOffset = Math.min(size * 0.04, horizDist * 0.25);
    const lookY = seaLevel + (heightMax - seaLevel) * 0.24;
    const minSafeY = seaLevel + Math.max(28, size * 0.12);
    const camY =
      vista?.elevation !== undefined
        ? Math.max(minSafeY, lookY + horizDist * Math.tan((vista.elevation * Math.PI) / 180))
        : Math.max(minSafeY, heightMax * 0.72);
    return {
      camPos: [sinA * horizDist, camY, cosA * horizDist],
      lookAt: [-sinA * lookOffset, lookY, -cosA * lookOffset],
    };
  }
  const lookY = seaLevel + (heightMax - seaLevel) * 0.28;
  const horizDist = Math.hypot(-size * 0.44, size * 0.46) / zoom;
  const defaultCamY = Math.max(heightMax * 0.72, seaLevel + 82);
  const camY =
    vista?.elevation !== undefined
      ? lookY + horizDist * Math.tan((vista.elevation * Math.PI) / 180)
      : lookY + (defaultCamY - lookY) / zoom;
  return {
    camPos: [Math.sin(az) * horizDist, camY, Math.cos(az) * horizDist],
    lookAt: [0, lookY, 0],
  };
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
    worldState: manifest.worldState || null,
  };
  const partUrls = [manifest.horizonFile, manifest.canopyFile].filter(Boolean);
  const parts = await Promise.all(
    partUrls.map((rel) => loadGlbFromCache(resolveRelativeUrl(rel, manifestUrl))),
  );
  for (const part of parts) {
    hideLowerLods(part.scene);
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
    hideLowerLods(gltf.scene);
    mixer = applyClipPose(gltf.scene, gltf.animations, spec.domain, spec.peakTimeSec);
    const box = computeTightBox(gltf.scene);
    fitDirectionalShadowBounds(studioScene, box);
    frameGlbCamera(camera, box, spec.domain);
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
    const { camPos, lookAt } = resolveWorldVistaCamera(loaded.manifest, spec.vista);
    const camera = new THREE.PerspectiveCamera(46, THUMB_WIDTH / THUMB_HEIGHT, 0.25, 4000);
    camera.position.set(camPos[0], camPos[1], camPos[2]);
    camera.lookAt(lookAt[0], lookAt[1], lookAt[2]);
    camera.updateMatrixWorld(true);
    camera.updateProjectionMatrix();

    atmo.attach(worldRoot, camera);
    atmo.setEnabled(true);
    atmo.update(camera, 0);
    water = mountWorldWater(worldRoot);
    water.update(1.2, atmo.getWaterEnv());
    post.setSize(THUMB_WIDTH, THUMB_HEIGHT);
    post.setEnabled(true);
    post.render(camera);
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
  let vista = null;
  if (img.dataset.thumbVista) {
    try {
      vista = JSON.parse(img.dataset.thumbVista);
    } catch {
      vista = null;
    }
  }
  const peakRaw = img.dataset.thumbPeak;
  const peakTimeSec = peakRaw !== undefined && peakRaw !== '' ? Number(peakRaw) : undefined;
  return {
    src,
    domain: img.dataset.thumbDomain || 'model',
    peakTimeSec: Number.isFinite(peakTimeSec) ? peakTimeSec : undefined,
    vista,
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
