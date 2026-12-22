import * as THREE from 'three';
import {
  createAshfoxRuntime,
  openWorldDelivery,
} from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { loadGlbFromCache } from '../../../packages/render-core/src/glbCache.ts';
import { disposeGlbTree as disposeObjectResources } from '../../../packages/render-core/src/glbLoad.ts';
import { computeAssetBounds } from '../../../packages/render-core/src/viewer/assetViewer.ts';
import {
  createGroundContactShadow,
  createStudioEnvironment,
  fitDirectionalShadowBounds,
  glbLook,
  groundContactY,
} from '../../../packages/render-core/src/viewportEnvironment.ts';

export { disposeObjectResources };

// The landing build resolves the two std defaults once, outside the browser.
export const landingLook = (gltf, domain) =>
  glbLook(gltf) ?? (domain === 'vfx' ? ASHFOX_VFX_LOOK : ASHFOX_DEFAULT_LOOK);

export const renderSceneWithLayers = (scene, camera, renderer) => {
  camera.layers.enable(2);
  renderer.render(scene, camera);
  camera.layers.disable(2);
};

const abortError = () => new DOMException('Aborted', 'AbortError');

const canonicalWorldKey = (src, structures) => {
  const url = String(src || '');
  const sorted = structures
    ? JSON.stringify(Object.entries(structures).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : '';
  return `${url}|${sorted}`;
};

const isImmutableSidecarUrl = (url) => {
  const clean = String(url).split(/[?#]/u)[0].toLowerCase();
  return clean.endsWith('.json') || clean.endsWith('.bin');
};

const isFiniteVec3 = (v) =>
  Array.isArray(v) && v.length >= 3 && v.slice(0, 3).every(Number.isFinite);

/** Validates a world manifest chunk entry before starting its fetch/decode. */
export const assertValidChunkSpec = (chunk, src) => {
  if (
    !chunk ||
    typeof chunk !== 'object' ||
    !Number.isSafeInteger(chunk.cx) ||
    !Number.isSafeInteger(chunk.cz)
  ) {
    throw new Error(`World ${src} contains invalid chunk coordinates`);
  }
  if (chunk.boundsMin !== undefined || chunk.boundsMax !== undefined) {
    if (!isFiniteVec3(chunk.boundsMin) || !isFiniteVec3(chunk.boundsMax)) {
      throw new Error(`World ${src} chunk ${chunk.cx},${chunk.cz} has invalid bounds`);
    }
    for (let i = 0; i < 3; i += 1) {
      if (chunk.boundsMin[i] > chunk.boundsMax[i]) {
        throw new Error(`World ${src} chunk ${chunk.cx},${chunk.cz} has inverted bounds`);
      }
    }
  }
  return chunk;
};

/** Validates the canonical world handle/root/metadata contract before consumers dereference it. */
export const assertValidWorldHandle = (world, src, { requireSpawnTarget = false } = {}) => {
  if (!world || typeof world !== 'object') {
    throw new Error(`World ${src} returned invalid handle`);
  }
  const root = world.root;
  if (!root || typeof root.updateMatrixWorld !== 'function' || !root.userData) {
    throw new Error(`World ${src} is missing required root/userData`);
  }
  const meta = root.userData.worldMeta;
  if (!meta || typeof meta !== 'object' || !(typeof meta.size === 'number' && meta.size > 0)) {
    throw new Error(`World ${src} is missing valid worldMeta`);
  }
  if (typeof world.streamAround !== 'function' || typeof world.getLoadedChunks !== 'function') {
    throw new Error(`World ${src} is missing required streaming API`);
  }
  if (requireSpawnTarget) {
    const target = meta.cameraSpawn?.target;
    if (!Array.isArray(target) || target.length < 3 || !target.slice(0, 3).every(Number.isFinite)) {
      throw new Error(`World manifest ${src} is missing required cameraSpawn.target`);
    }
  }
  return world;
};

const MAX_WARM_SESSIONS = 2;
const worldSessions = new Map();
let activeWorldLeases = 0;
let sessionCreated = 0;
let sessionReused = 0;
let manifestFetches = 0;

export const getWorldAcquisitionStats = () => ({
  activeLeases: activeWorldLeases,
  warmSessions: worldSessions.size,
  totalCreated: sessionCreated,
  totalReused: sessionReused,
  manifestFetches,
});

const waitOnShared = (session, promise, signal) => {
  if (signal?.aborted || session.controller.signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    let settled = false;
    const leave = () => {
      if (settled) return false;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      session.controller.signal.removeEventListener('abort', onAbort);
      return true;
    };
    const onAbort = () => {
      if (leave()) reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    session.controller.signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => leave() && resolve(value),
      (err) => leave() && reject(err),
    );
  });
};

const destroyWorldSession = (session) => {
  if (session.disposed) return;
  session.disposed = true;
  if (worldSessions.get(session.key) === session) worldSessions.delete(session.key);
  session.controller.abort();
  session.sidecarCache.clear();
  session.delivery?.dispose();
  session.delivery = null;
};

const evictIdleSessions = () => {
  for (const [key, session] of worldSessions) {
    if (worldSessions.size <= MAX_WARM_SESSIONS) break;
    if (session.refs > 0) continue;
    worldSessions.delete(key);
    destroyWorldSession(session);
  }
};

export const disposeWorldSessions = () => {
  for (const session of [...worldSessions.values()]) destroyWorldSession(session);
  worldSessions.clear();
};

const releaseWorldSession = (session) => {
  session.refs = Math.max(0, session.refs - 1);
  activeWorldLeases = Math.max(0, activeWorldLeases - 1);
  if (session.disposed || session.refs > 0) return;
  // Keep resolved delivery/sidecar caches warm across same-page scroll-outs so re-entry does
  // not re-fetch or re-mint Blob URLs (which defeats texture reuse and leaks ImageBitmaps).
  // Navigation (pagehide) calls disposeWorldSessions() to revoke everything immediately.
  if (!session.ready) destroyWorldSession(session);
  else evictIdleSessions();
};

const createWorldSession = (key, src) => {
  const controller = new AbortController();
  const session = {
    key,
    src,
    controller,
    refs: 0,
    ready: false,
    disposed: false,
    delivery: null,
    sidecarCache: new Map(),
    initPromise: null,
  };
  session.initPromise = openWorldDelivery(src, {
    signal: controller.signal,
    loadGlbImpl: loadGlbFromCache,
  })
    .then((delivery) => {
      if (session.disposed) {
        delivery.dispose();
        throw abortError();
      }
      session.delivery = delivery;
      session.ready = true;
      return delivery;
    })
    .catch((err) => {
      if (worldSessions.get(key) === session) worldSessions.delete(key);
      throw err;
    });
  return session;
};

const createSessionFetch =
  (session, delivery) =>
  async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input.url;
    const reqSignal = init.signal;
    if (!isImmutableSidecarUrl(rawUrl)) {
      return delivery.fetchFn(input, init);
    }
    const cacheKey = String(rawUrl).split('#')[0];
    let entry = session.sidecarCache.get(cacheKey);
    if (!entry) {
      if (cacheKey.split('?')[0].endsWith('.world.json')) manifestFetches += 1;
      entry = delivery
        .fetchFn(input, { ...init, signal: session.controller.signal })
        .then(async (res) => {
          if (!res.ok)
            return {
              ok: false,
              status: res.status,
              statusText: res.statusText,
              bytes: null,
              contentType: '',
            };
          const bytes = new Uint8Array(await res.arrayBuffer());
          return {
            ok: true,
            status: res.status,
            statusText: res.statusText,
            bytes,
            contentType: res.headers.get('Content-Type') || 'application/octet-stream',
          };
        })
        .catch((err) => {
          session.sidecarCache.delete(cacheKey);
          throw err;
        });
      session.sidecarCache.set(cacheKey, entry);
    }
    const cached = await waitOnShared(session, entry, reqSignal);
    if (!cached.ok) {
      return new Response(null, { status: cached.status, statusText: cached.statusText });
    }
    return new Response(cached.bytes.slice(), {
      status: cached.status,
      statusText: cached.statusText,
      headers: {
        'Content-Type': cached.contentType,
        'Content-Length': String(cached.bytes.byteLength),
      },
    });
  };

export const acquireWorldSession = async (src, { signal, structures } = {}) => {
  if (signal?.aborted) throw abortError();
  const key = canonicalWorldKey(src, structures);
  let session = worldSessions.get(key);
  if (session && !session.disposed) {
    sessionReused += 1;
  } else {
    sessionCreated += 1;
    session = createWorldSession(key, src);
    worldSessions.set(key, session);
  }
  session.refs += 1;
  activeWorldLeases += 1;
  // Touch LRU order.
  worldSessions.delete(key);
  worldSessions.set(key, session);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseWorldSession(session);
  };
  try {
    const delivery = await waitOnShared(session, session.initPromise, signal);
    const fetchFn = createSessionFetch(session, delivery);
    return { delivery, fetchFn, release };
  } catch (err) {
    release();
    throw err;
  }
};

export const loadWorldRuntime = async ({
  scene,
  renderer,
  camera,
  src,
  signal,
  structures,
  requireSpawnTarget = false,
  session: heldSession = null,
}) => {
  const ownsSession = !heldSession;
  const session = heldSession ?? (await acquireWorldSession(src, { signal, structures }));
  let runtime;
  try {
    runtime = createAshfoxRuntime({
      scene,
      renderer,
      camera,
      quality: 'balanced',
      loader: { loadAsync: (url) => session.delivery.loadGlb(url, { signal }) },
      fetchFn: session.fetchFn,
    });
    const disposeRuntime = runtime.dispose.bind(runtime);
    runtime.dispose = () => {
      disposeRuntime();
      if (ownsSession) session.release();
    };
  } catch (err) {
    if (ownsSession) session.release();
    throw err;
  }
  try {
    const world = await runtime.loadWorld(src, {
      signal,
      structures,
      delivery: session.delivery,
      enableAtmosphere: false,
      streamSidecars: true,
    });
    assertValidWorldHandle(world, src, { requireSpawnTarget });
    return { runtime, world };
  } catch (err) {
    runtime.dispose();
    throw err;
  }
};

const BACKDROP_CONFIG = Object.freeze({
  obsidian: { background: null, gridMain: 0x3b4352, gridSub: 0x252b36 },
  slate: { background: '#1e2531', gridMain: 0x4c586b, gridSub: 0x2f3847 },
  light: { background: '#e3e8f0', gridMain: 0x8e99aa, gridSub: 0xc2cbd8 },
});

export const createStudioStage = (scene, renderer, host) => {
  let studio = null;
  let activeWorld = null;
  let groundShadow = null;
  let groundStage = false;
  let gridHelper = null;
  let activeBounds = null;
  let activeDomain = 'model';
  let activeBackdrop = 'obsidian';
  let activeLook = null;
  let gridVisible = false;
  let wireframeEnabled = false;
  let activeModelRoot = null;
  let parked = false;
  const originalWireframes = new WeakMap();

  const disposeGround = () => {
    if (!groundShadow) return;
    scene.remove(groundShadow.object);
    groundShadow.dispose();
    groundShadow = null;
  };
  const disposeGrid = () => {
    if (!gridHelper) return;
    scene.remove(gridHelper);
    disposeObjectResources(gridHelper);
    gridHelper = null;
  };
  const applyBackdrop = (preset) => {
    activeBackdrop = BACKDROP_CONFIG[preset] ? preset : 'obsidian';
    const cfg = BACKDROP_CONFIG[activeBackdrop];
    host.dataset.viewerBackdrop = activeBackdrop;
    const mode = cfg.background === null ? 'sky' : 'neutral';
    const color = cfg.background ? new THREE.Color(cfg.background) : undefined;
    if (studio) studio.setBackdrop(mode, color);
    else if (activeWorld) {
      const sky = scene.getObjectByName('ashfoxWorldSky');
      if (sky) sky.visible = mode === 'sky';
      scene.background = mode === 'sky' ? null : (color ?? null);
      if (mode !== 'sky') renderer.setClearColor(0, 0);
    }
    if (
      !activeBounds ||
      activeBounds.isEmpty() ||
      activeDomain === 'vfx' ||
      activeDomain === 'world'
    )
      disposeGround();
    else {
      const studioStage = cfg.background === null;
      if (!groundShadow || groundStage !== studioStage) {
        disposeGround();
        groundShadow = createGroundContactShadow(activeBounds, { studioStage });
        groundStage = studioStage;
        scene.add(groundShadow.object);
      } else groundShadow.update(activeBounds);
    }
    disposeGrid();
    if (activeBounds && !activeBounds.isEmpty()) {
      const center = activeBounds.getCenter(new THREE.Vector3());
      const size = activeBounds.getSize(new THREE.Vector3());
      const gridSize = Math.max(2, Math.ceil(Math.max(size.x, size.z, 1) * 2.4));
      const grid = new THREE.GridHelper(
        gridSize,
        Math.min(24, Math.max(8, Math.round(gridSize * 2))),
        cfg.gridMain,
        cfg.gridSub,
      );
      grid.position.set(center.x, groundContactY(activeBounds) + 0.001, center.z);
      grid.visible = gridVisible;
      for (const mat of Array.isArray(grid.material) ? grid.material : [grid.material]) {
        mat.transparent = true;
        mat.opacity = activeBackdrop === 'light' ? 0.5 : 0.65;
      }
      gridHelper = grid;
      scene.add(grid);
    }
    return activeBackdrop;
  };
  const applyWireframe = (enabled) => {
    wireframeEnabled = Boolean(enabled);
    activeModelRoot?.traverse((obj) => {
      if (!obj.isMesh || !obj.material) return;
      for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
        if (!originalWireframes.has(mat)) originalWireframes.set(mat, Boolean(mat.wireframe));
        mat.wireframe = wireframeEnabled ? true : originalWireframes.get(mat);
      }
    });
    return wireframeEnabled;
  };
  const mountStudioEnv = (root, camera, look) => {
    studio = createStudioEnvironment(renderer, scene, camera, {
      look,
      quality: 'balanced',
      backdrop: 'sky',
    });
    studio.prepare(root);
    fitDirectionalShadowBounds(scene, activeBounds);
  };

  applyBackdrop('obsidian');

  return {
    attachModel: (root, domain = 'model', camera, precomputedBounds, look, world = null) => {
      activeModelRoot = root;
      activeDomain = domain || 'model';
      activeLook = look ?? null;
      parked = false;
      root.updateMatrixWorld(true);
      activeBounds = precomputedBounds ?? computeAssetBounds(root, activeDomain);
      if (activeDomain === 'world' && world) {
        activeWorld = world;
        world.attachAtmosphere(renderer, camera);
      } else {
        // Diorama worlds use StudioEnvironment's atmosphere; hide the unused world sunVis hook
        // so Three.js does not allocate its 256x256 cloud field target during render.
        if (world) {
          const sunSync = root.getObjectByName('ashfoxSunDepthSync');
          if (sunSync) sunSync.visible = false;
        }
        mountStudioEnv(root, camera, look);
      }
      applyBackdrop(activeBackdrop);
      applyWireframe(wireframeEnabled);
      return activeBounds;
    },
    park: () => {
      if (parked || !studio) return false;
      parked = true;
      studio.dispose();
      studio = null;
      return true;
    },
    restore: (camera) => {
      if (!parked || !activeModelRoot || activeDomain === 'world') return false;
      parked = false;
      mountStudioEnv(activeModelRoot, camera, activeLook);
      applyBackdrop(activeBackdrop);
      applyWireframe(wireframeEnabled);
      return true;
    },
    disposeModel: (root, isWorld = Boolean(activeWorld && root === activeModelRoot)) => {
      if (root === activeModelRoot) {
        activeModelRoot = activeWorld = activeBounds = activeLook = null;
        parked = false;
        if (groundShadow) groundShadow.object.visible = false;
        studio?.dispose();
        studio = null;
      }
      if (!isWorld) disposeObjectResources(root);
    },
    setBackdrop: applyBackdrop,
    setGrid: (visible) => {
      gridVisible = Boolean(visible);
      if (gridHelper) gridHelper.visible = gridVisible;
      return gridVisible;
    },
    setWireframe: applyWireframe,
    update: (camera, delta) => !parked && activeWorld?.update(delta, camera),
    rebakeAtmosphere: () => (studio ? studio.rebake() : activeWorld?.atmosphere?.rebake()),
    render: (camera) =>
      studio ? (studio.render(camera), true) : Boolean(activeWorld?.render(camera)),
    resize: () => {},
    get isParked() {
      return parked;
    },
    getState: () => ({ backdrop: activeBackdrop, grid: gridVisible, wireframe: wireframeEnabled }),
    dispose: () => {
      disposeGround();
      disposeGrid();
      studio?.dispose();
      studio = activeWorld = activeModelRoot = activeBounds = activeLook = null;
      parked = false;
    },
  };
};
