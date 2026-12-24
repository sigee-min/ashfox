import * as THREE from 'three';
import { createAshfoxRuntime } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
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

const isFiniteVec3 = (v) =>
  Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);

/** Validates the canonical world handle/root/metadata contract before consumers dereference it. */
export const assertValidWorldHandle = (world, src) => {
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
  if (typeof world.streamAround !== 'function' || typeof world.shownTiles !== 'function') {
    throw new Error(`World ${src} is missing required streaming API`);
  }
  const start = world.world?.start;
  if (!isFiniteVec3(start?.position) || !isFiniteVec3(start?.target)) {
    throw new Error(`World ${src} is missing its start view`);
  }
  return world;
};

/** The root states the start view of the scene as its spawn, and the world takes its lens. */
const applyStartView = (world) => {
  const { position, target, camera } = world.world.start;
  world.root.userData.worldMeta.cameraSpawn = { position, target };
  world.setCamera(camera);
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
  if (worldSessions.get(session.src) === session) worldSessions.delete(session.src);
  session.controller.abort();
  session.files.clear();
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
  // The files of a world that loaded stay warm across same-page scroll-outs, so re-entry does not
  // fetch them again. Navigation (pagehide) calls disposeWorldSessions() to drop everything.
  if (!session.ready) destroyWorldSession(session);
  else evictIdleSessions();
};

/**
 * Keeps each whole file of a world once. A range of a tile pack and the answer of a failed request
 * are not kept, so a retry asks the server again.
 */
const createSessionFetch =
  (session) =>
  async (input, init = {}) => {
    const url = String(input);
    const own = session.controller.signal;
    if (init.headers?.Range) {
      return fetch(url, { ...init, signal: AbortSignal.any([own, init.signal].filter(Boolean)) });
    }
    let entry = session.files.get(url);
    if (!entry) {
      if (url.split('?')[0].endsWith('/current.json')) manifestFetches += 1;
      entry = fetch(url, { signal: own })
        .then(async (res) => {
          if (res.ok) return { status: 200, bytes: await res.arrayBuffer() };
          session.files.delete(url);
          return { status: res.status, bytes: null };
        })
        .catch((err) => {
          session.files.delete(url);
          throw err;
        });
      session.files.set(url, entry);
    }
    const { status, bytes } = await waitOnShared(session, entry, init.signal);
    return new Response(bytes, { status });
  };

export const acquireWorldSession = async (src, { signal } = {}) => {
  if (signal?.aborted) throw abortError();
  let session = worldSessions.get(src);
  if (session && !session.disposed) {
    sessionReused += 1;
  } else {
    sessionCreated += 1;
    session = {
      src,
      controller: new AbortController(),
      refs: 0,
      ready: false,
      disposed: false,
      files: new Map(),
    };
  }
  session.refs += 1;
  activeWorldLeases += 1;
  // Touch LRU order.
  worldSessions.delete(src);
  worldSessions.set(src, session);
  let released = false;
  return {
    fetchFn: createSessionFetch(session),
    loaded: () => {
      session.ready = true;
    },
    release: () => {
      if (released) return;
      released = true;
      releaseWorldSession(session);
    },
  };
};

export const loadWorldRuntime = async ({
  scene,
  renderer,
  camera,
  src,
  signal,
  session: heldSession = null,
}) => {
  const ownsSession = !heldSession;
  const session = heldSession ?? (await acquireWorldSession(src, { signal }));
  let runtime;
  try {
    runtime = createAshfoxRuntime({
      scene,
      renderer,
      camera,
      quality: 'balanced',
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
    const world = await runtime.loadWorld(src, { signal, enableAtmosphere: false });
    assertValidWorldHandle(world, src);
    applyStartView(world);
    session.loaded();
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
