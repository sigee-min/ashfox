import * as THREE from 'three';
import { createAshfoxRuntime } from '../../../packages/library/sdk/three/adapters/v185/index.ts';
import { loadGlbFromCache } from '../../../packages/render-core/src/glbCache.ts';
import { openWorldDelivery } from '../worldDelivery.js';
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

export const loadWorldRuntime = async ({ scene, renderer, camera, src, signal, structures }) => {
  const delivery = await openWorldDelivery(src, {
    signal,
    loadGlbImpl: loadGlbFromCache,
  });
  let runtime;
  try {
    runtime = createAshfoxRuntime({
      scene,
      renderer,
      camera,
      quality: 'balanced',
      loader: { loadAsync: (url) => delivery.loadGlb(url, { signal }) },
      fetchFn: delivery.fetchFn,
    });
    const disposeRuntime = runtime.dispose.bind(runtime);
    runtime.dispose = () => {
      disposeRuntime();
      delivery.dispose();
    };
  } catch (err) {
    delivery.dispose();
    throw err;
  }
  try {
    const world = await runtime.loadWorld(src, {
      signal,
      structures,
      enableAtmosphere: false,
      streamSidecars: true,
    });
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
  let gridVisible = false;
  let wireframeEnabled = false;
  let activeModelRoot = null;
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

  applyBackdrop('obsidian');

  return {
    attachModel: (root, domain = 'model', camera, precomputedBounds, look, world = null) => {
      activeModelRoot = root;
      activeDomain = domain || 'model';
      root.updateMatrixWorld(true);
      activeBounds = precomputedBounds ?? computeAssetBounds(root, activeDomain);
      if (activeDomain === 'world' && world) {
        activeWorld = world;
        world.attachAtmosphere(renderer, camera);
      } else {
        studio = createStudioEnvironment(renderer, scene, camera, {
          look,
          quality: 'balanced',
          backdrop: 'sky',
        });
        studio.prepare(root);
        fitDirectionalShadowBounds(scene, activeBounds);
      }
      applyBackdrop(activeBackdrop);
      applyWireframe(wireframeEnabled);
      return activeBounds;
    },
    disposeModel: (root, isWorld = Boolean(activeWorld && root === activeModelRoot)) => {
      if (root === activeModelRoot) {
        activeModelRoot = activeWorld = activeBounds = null;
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
    update: (camera, delta) => activeWorld?.update(delta, camera),
    rebakeAtmosphere: () => (studio ? studio.rebake() : activeWorld?.atmosphere?.rebake()),
    render: (camera) =>
      studio ? (studio.render(camera), true) : Boolean(activeWorld?.render(camera)),
    resize: () => {},
    getState: () => ({ backdrop: activeBackdrop, grid: gridVisible, wireframe: wireframeEnabled }),
    dispose: () => {
      disposeGround();
      disposeGrid();
      studio?.dispose();
      studio = activeWorld = activeModelRoot = activeBounds = null;
    },
  };
};
